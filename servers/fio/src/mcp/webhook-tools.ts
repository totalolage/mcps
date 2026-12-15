import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { G, guardedOutput } from "@mcps/core/mcp/untrusted.js";
import { Clock, Context, Effect, Layer, Schema } from "effect";
import { McpServer, Tool, Toolkit } from "effect/ai";
import { FetchHttpClient } from "effect/http";
import { type Account, Accounts } from "../accounts.js";
import { Database } from "../cache/db.js";
import { AppConfig } from "../config.js";
import { CacheError, ConfigError, InvalidInput } from "../errors.js";
import { FioApi } from "../fio-api.js";
import { opensDatabase } from "../instance-lease.js";
import { Redactor } from "../redaction.js";
import { FilterSchema, testPayload, validFilter } from "../webhooks/model.js";
import { makeWebhookStore, type WebhookStore } from "../webhooks/store.js";
import { loadTargets, type Target } from "../webhooks/targets.js";
import { baseline, belongsTo, makeWorker, runWorker, targetFor } from "../webhooks/worker.js";
import { annotateTool, JsonObject, ToolFailure, toolsForAccounts, withAccount } from "./common.js";
import { permittedAccount } from "./permissions.js";
import { BANK_CODE, SYMBOL } from "./untrusted-policy.js";

const database = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.mapError(effect, () => new CacheError({ operation: "access webhook subscriptions" }));

interface Settings {
  readonly store: WebhookStore;
  readonly targets: readonly Target[];
}
export class Webhooks extends Context.Service<Webhooks, Settings | null>()("fio/Webhooks") {
  // Construct once outside the transport, even when no MCP client is connected.
  static readonly Live = Layer.unwrap(
    Effect.gen(function* () {
      const targets = yield* loadTargets.pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, FetchHttpClient.layer)));
      if (!targets.length) return Layer.succeed(Webhooks, null);
      const config = yield* AppConfig;
      if (!opensDatabase(config))
        return yield* new ConfigError({
          detail: "Webhook subscriptions require the database lease. Enable FIO_CACHE_ENABLED or HTTP with OAuth.",
        });
      return Layer.effect(
        Webhooks,
        Effect.gen(function* () {
          const store = yield* makeWebhookStore();
          yield* runWorker(makeWorker(store, targets, yield* Accounts, yield* FioApi, config.cache));
          return { store, targets };
        }),
      ).pipe(Layer.provide(Database.Live));
    }),
  );
}

export function makeWebhookToolkit(names: readonly string[]) {
  const make = <const N extends string, F extends Schema.Struct.Fields>(
    name: N,
    title: string,
    description: string,
    fields: F,
  ) =>
    annotateTool(
      Tool.make(name, {
        description,
        parameters: withAccount(fields, names),
        success: JsonObject,
        failure: ToolFailure,
        failureMode: "error",
      }),
      {
        title,
        readOnly: name === "list_transaction_subscriptions",
        destructive: name === "delete_transaction_subscription" || name === "update_transaction_subscription",
        openWorld: true,
      },
    );
  const id = Schema.String;
  const target = Schema.String.annotate({
    description: "Operator-approved HTTPS target name from list_transaction_subscriptions.",
  });
  const filter = Schema.optionalKey(FilterSchema);
  const enabled = Schema.optionalKey(Schema.Boolean);
  return Toolkit.make(
    make(
      "create_transaction_subscription",
      "Create transaction subscription",
      "Take a baseline and forward new matching full transactions to a configured webhook. Filters combine with AND. Defaults to enabled and all movements.",
      { target, filter, enabled },
    ),
    make(
      "list_transaction_subscriptions",
      "List transaction subscriptions",
      "List approved targets and account subscriptions with polling status, pending and dead delivery counts.",
      {},
    ),
    make(
      "update_transaction_subscription",
      "Update transaction subscription",
      "Replace supplied settings. A filter replaces the whole filter. Disabling pauses polling and delivery until resumed.",
      { id, target: Schema.optionalKey(target), filter, enabled },
    ),
    make(
      "delete_transaction_subscription",
      "Delete transaction subscription",
      "Remove a subscription and discard its queued deliveries and history.",
      { id },
    ),
    make(
      "test_transaction_subscription",
      "Test transaction subscription",
      "Send a synthetic test event immediately, even when paused. Does not read the bank or enqueue retries.",
      { id },
    ),
  );
}

const invalid = (detail: string) => new InvalidInput({ detail });
const filterGuard = G.struct({
  counterpartyNameContains: G.text(),
  messageContains: G.text(),
  type: G.text(),
  counterpartyAccount: G.id(/^(?:(?:\d{1,6}-)?\d{1,10}(?:\/\d{4})?|[A-Z]{2}\d{2}[A-Z0-9]{11,30})$/),
  counterpartyBankCode: G.id(BANK_CODE),
  variableSymbol: G.id(SYMBOL),
  constantSymbol: G.id(SYMBOL),
  specificSymbol: G.id(SYMBOL),
});

export const makeWebhookHandlers = Effect.fn("Webhooks.handlers")(function* (
  toolkit: ReturnType<typeof makeWebhookToolkit>,
  { store, targets }: Settings,
) {
  const accounts = yield* Accounts;
  const fio = yield* FioApi;
  const out = guardedOutput((yield* Redactor).redactDeep);
  const find = Effect.fnUntraced(function* (account: Account, id: string) {
    const sub = (yield* database(store.list())).find((s) => s.id === id && belongsTo(s, account));
    if (!sub) return yield* invalid("Unknown subscription for this account.");
    return sub;
  });
  const destination = (account: Account, name: string) => {
    const target = targetFor(targets, account, name);
    return target ? Effect.succeed(target) : Effect.fail(invalid("Target unavailable for this account."));
  };
  return toolkit.of({
    create_transaction_subscription: (args) =>
      out(
        Effect.gen(function* () {
          const account = yield* permittedAccount(accounts, args.account);
          yield* destination(account, args.target);
          const filter = args.filter ?? {};
          if (!validFilter(filter)) return yield* invalid("Invalid transaction filter.");
          const { day, ids } = yield* baseline(fio, account);
          const { id } = yield* database(
            store.create(account, args.target, filter, args.enabled ?? true, day, ids, yield* Clock.currentTimeMillis),
          );
          return { id, account: account.name };
        }),
      ),
    list_transaction_subscriptions: (args) =>
      out(
        Effect.gen(function* () {
          const account = yield* permittedAccount(accounts, args.account);
          const available = targets.filter((t) => t.accounts.includes(account.name)).map((t) => t.name);
          const subscriptions = (yield* database(store.list()))
            .filter((s) => belongsTo(s, account))
            .map(({ accountId: _, fingerprint: __, ...s }) => ({ ...s, targetAvailable: available.includes(s.target) }));
          return { account: account.name, targets: available, subscriptions };
        }),
        G.struct({ subscriptions: G.array(G.struct({ filter: filterGuard })) }),
      ),
    update_transaction_subscription: (args) =>
      out(
        Effect.gen(function* () {
          const account = yield* permittedAccount(accounts, args.account);
          const sub = yield* find(account, args.id);
          if (args.target !== undefined) yield* destination(account, args.target);
          const filter = args.filter ?? sub.filter;
          if (!validFilter(filter)) return yield* invalid("Invalid transaction filter.");
          const updated = yield* database(store.update(sub, args.target ?? sub.target, filter, args.enabled ?? sub.enabled));
          if (!updated) return yield* invalid("Subscription changed or target has pending deliveries. List again.");
          return { id: sub.id, updated };
        }),
      ),
    delete_transaction_subscription: (args) =>
      out(
        Effect.gen(function* () {
          const account = yield* permittedAccount(accounts, args.account);
          const deleted = yield* database(store.remove(yield* find(account, args.id)));
          return { id: args.id, deleted };
        }),
      ),
    test_transaction_subscription: (args) =>
      out(
        Effect.gen(function* () {
          const account = yield* permittedAccount(accounts, args.account);
          const sub = yield* find(account, args.id);
          const target = yield* destination(account, sub.target);
          return { id: sub.id, delivered: yield* target.send(testPayload(sub.id, account.name)) };
        }),
      ),
  });
});

export const WebhookToolsLive = Layer.unwrap(
  Effect.map(Webhooks, (settings) =>
    settings === null
      ? Layer.empty
      : toolsForAccounts((names) => {
          const toolkit = makeWebhookToolkit(names);
          return McpServer.registerToolkit(toolkit).pipe(
            Effect.provide(toolkit.toLayer(makeWebhookHandlers(toolkit, settings))),
          );
        }),
  ),
);
