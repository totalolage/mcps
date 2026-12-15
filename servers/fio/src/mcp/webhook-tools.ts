import { G, guardedOutput } from "@mcps/core/mcp/untrusted.js";
import { CurrentPrincipal } from "@mcps/core/transport/principal.js";
import { Clock, Effect, Layer, Schema } from "effect";
import { McpServer, Tool, Toolkit } from "effect/ai";
import { type Account, Accounts } from "../accounts.js";
import { CacheError, InvalidInput } from "../errors.js";
import { Redactor } from "../redaction.js";
import { resolveTarget, sealEndpoint, targetFor } from "../webhooks/destinations.js";
import type { Endpoint } from "../webhooks/endpoint.js";
import { FilterSchema, validFilter } from "../webhooks/model.js";
import { type Settings, Webhooks } from "../webhooks/service.js";
import type { Subscription } from "../webhooks/store.js";
import { belongsTo, sendTest } from "../webhooks/worker.js";
import { annotateTool, JsonObject, ToolFailure, toolsForAccounts, withAccount } from "./common.js";
import { permittedAccount, WEBHOOK_SCOPES } from "./permissions.js";
import { BANK_CODE, SYMBOL } from "./untrusted-policy.js";

const database = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.mapError(effect, () => new CacheError({ operation: "access webhook subscriptions" }));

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
  const endpoint = Schema.optionalKey(
    Schema.Struct({
      url: Schema.String.annotate({ description: "Public HTTPS receiver URL. Do not put credentials in the URL." }),
      signingSecret: Schema.String.annotate({
        description: "Write-only Standard Webhooks whsec_ key shared with this receiver. Supply through a trusted client.",
      }),
      bearerToken: Schema.optionalKey(
        Schema.String.annotate({ description: "Optional write-only receiver bearer token, separate from the signing key." }),
      ),
      signatureScheme: Schema.optionalKey(
        Schema.Literals(["standard", "stripe"]).annotate({
          description:
            "Signature header format. 'standard' (default) is Standard Webhooks v1 ('v1,<base64>') over '<webhook-id>.<webhook-timestamp>.<body>' keyed with the base64-decoded whsec_ bytes. 'stripe' is 't=<unix>,v1=<hex>' over '<unix>.<body>' keyed with the raw UTF-8 bytes of the full whsec_ string.",
        }),
      ),
    }),
  );
  const filter = Schema.optionalKey(FilterSchema);
  const enabled = Schema.optionalKey(Schema.Boolean);
  return Toolkit.make(
    make(
      "create_transaction_subscription",
      "Create transaction subscription",
      "Forward matching transactions newly cached from today onward to a webhook. Provide endpoint or a configured target name. Filters combine with AND. Defaults to enabled and all movements.",
      { target: Schema.optionalKey(target), endpoint, filter, enabled },
    ),
    make(
      "list_transaction_subscriptions",
      "List transaction subscriptions",
      "List configured targets and this grant’s subscriptions with pending and dead delivery counts.",
      {},
    ),
    make(
      "update_transaction_subscription",
      "Update transaction subscription",
      "Replace supplied settings. Supply the entire endpoint to rotate credentials. A filter replaces the whole filter. Disabling holds queued events and skips new arrivals.",
      { id, target: Schema.optionalKey(target), endpoint, filter, enabled },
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
  { store, targets, dataKey }: Settings,
) {
  const accounts = yield* Accounts;
  const out = guardedOutput((yield* Redactor).redactDeep);
  const access = Effect.fnUntraced(function* (name: string | undefined) {
    const account = yield* permittedAccount(accounts, name, WEBHOOK_SCOPES);
    const owner = (yield* CurrentPrincipal).subject;
    return { account, owner };
  });
  const find = Effect.fnUntraced(function* (account: Account, owner: string, id: string) {
    const sub = (yield* database(store.list())).find((s) => s.id === id && s.owner === owner && belongsTo(s, account));
    if (!sub) return yield* invalid("Unknown subscription for this account.");
    return sub;
  });
  const destination = Effect.fnUntraced(function* (
    account: Account,
    owner: string,
    name: string | undefined,
    endpoint: Endpoint | undefined,
    previous?: Subscription,
  ) {
    if (endpoint !== undefined && name !== undefined) return yield* invalid("Choose either endpoint or target.");
    if (endpoint !== undefined) return yield* sealEndpoint(endpoint, owner, account, dataKey, previous);
    if (name !== undefined) {
      if (!targetFor(targets, account, name)) return yield* invalid("Target unavailable for this account.");
      return { name, sealed: null };
    }
    if (!previous) return yield* invalid("Supply an endpoint or a configured target.");
    return { name: previous.target, sealed: previous.sealed };
  });
  return toolkit.of({
    create_transaction_subscription: (args) =>
      out(
        Effect.gen(function* () {
          const { account, owner } = yield* access(args.account);
          const dest = yield* destination(account, owner, args.target, args.endpoint);
          const filter = args.filter ?? {};
          if (!validFilter(filter)) return yield* invalid("Invalid transaction filter.");
          const { id } = yield* database(
            store.create(
              account,
              dest.name,
              filter,
              args.enabled ?? true,
              yield* Clock.currentTimeMillis,
              owner,
              dest.sealed,
            ),
          );
          return { id, account: account.name };
        }),
      ),
    list_transaction_subscriptions: (args) =>
      out(
        Effect.gen(function* () {
          const { account, owner } = yield* access(args.account);
          const available = targets.filter((t) => t.accounts.includes(account.name)).map((t) => t.name);
          const subscriptions = (yield* database(store.list()))
            .filter((s) => s.owner === owner && belongsTo(s, account))
            .map((s) => ({
              id: s.id,
              target: s.target,
              enabled: s.enabled,
              filter: s.filter,
              createdAt: s.createdAt,
              pending: s.pending,
              dead: s.dead,
              revision: s.revision,
              targetAvailable: !!resolveTarget(s, account, targets, dataKey),
            }));
          return { account: account.name, clientEndpoints: !!dataKey, targets: available, subscriptions };
        }),
        G.struct({ subscriptions: G.array(G.struct({ filter: filterGuard })) }),
      ),
    update_transaction_subscription: (args) =>
      out(
        Effect.gen(function* () {
          const { account, owner } = yield* access(args.account);
          const sub = yield* find(account, owner, args.id);
          const dest = yield* destination(account, owner, args.target, args.endpoint, sub);
          const filter = args.filter ?? sub.filter;
          if (!validFilter(filter)) return yield* invalid("Invalid transaction filter.");
          const updated = yield* database(store.update(sub, dest.name, filter, args.enabled ?? sub.enabled, dest.sealed));
          if (!updated) return yield* invalid("Subscription changed or target has pending deliveries. List again.");
          return { id: sub.id, updated };
        }),
      ),
    delete_transaction_subscription: (args) =>
      out(
        Effect.gen(function* () {
          const { account, owner } = yield* access(args.account);
          const deleted = yield* database(store.remove(yield* find(account, owner, args.id)));
          return { id: args.id, deleted };
        }),
      ),
    test_transaction_subscription: (args) =>
      out(
        Effect.gen(function* () {
          const { account, owner } = yield* access(args.account);
          const sub = yield* find(account, owner, args.id);
          const target = resolveTarget(sub, account, targets, dataKey);
          if (!target) return yield* invalid("Destination unavailable.");
          return { id: sub.id, delivered: yield* database(sendTest(sub, account, target, store)) };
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
