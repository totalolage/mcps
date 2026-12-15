import { assert, describe, it } from "@effect/vitest";
import { CurrentPrincipal, LocalPrincipalLive, NO_PRINCIPAL } from "@mcps/core/transport/principal.js";
import { ConfigProvider, Effect, Layer, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { Accounts, makeAccounts, toAccount } from "../src/accounts.js";
import { ServicesLive } from "../src/app.js";
import { SERVER_MIGRATIONS } from "../src/cache/db.js";
import { PLAINTEXT } from "../src/cache/encryption.js";
import { Transactions } from "../src/cache/service.js";
import { makeCacheStore } from "../src/cache/store.js";
import { ConfigError, InvalidInput, PermissionDenied } from "../src/errors.js";
import { makeWebhookHandlers, makeWebhookToolkit } from "../src/mcp/webhook-tools.js";
import { makeRedactor, Redactor } from "../src/redaction.js";
import { Webhooks } from "../src/webhooks/service.js";
import { makeWebhookStore } from "../src/webhooks/store.js";
import { makeWorker, runWorker } from "../src/webhooks/worker.js";
import { NOW, setNow, TODAY, tx } from "./support/cache.js";
import { memoryDatabase } from "./support/database.js";
import { STATEMENT } from "./support/fio-api.js";

const business = (token: string) =>
  toAccount({ name: "Business", token: Redacted.make(token), accountNumber: undefined, currency: undefined }, "business");
const old = tx(1, TODAY, 10);
const setup = Effect.fnUntraced(function* () {
  yield* setNow();
  const accounts = yield* makeAccounts([business("original")]);
  const sent: string[] = [];
  const targets = [
    {
      name: "routine",
      accounts: ["Business", "Business pay"],
      sendDetailed: (body: string) =>
        Effect.sync(() => {
          sent.push(body);
          return { ok: true, status: 204, error: null };
        }),
      send: (body: string) =>
        Effect.sync(() => {
          sent.push(body);
          return true;
        }),
    },
  ];
  const store = yield* makeWebhookStore();
  const tools = yield* makeWebhookHandlers(makeWebhookToolkit(["Business"]), { store, targets }).pipe(
    Effect.provideService(Accounts, accounts),
    Effect.provideService(Redactor, makeRedactor([])),
  );
  const sealing = { encrypt: true, dataKey: Redacted.make(new Uint8Array(32)) };
  const worker = makeWorker(store, targets, accounts, sealing);
  const cache = yield* makeCacheStore(sealing, worker.onCommit);
  const commit = (...rows: (typeof old)[]) =>
    cache.commit({
      accountName: "Business",
      tokenFingerprint: business("original").tokenFingerprint,
      fetchedAt: NOW,
      statement: { ...STATEMENT, transactions: rows, transactionCount: rows.length },
    });
  return { tools, store, sent, accounts, targets, commit, cache, deliver: Effect.all(worker.dispatchers) };
});

const configured = (env: Record<string, string>) =>
  Effect.gen(function* () {
    const hooks = yield* Webhooks;
    if (!hooks) return null;
    const [account] = yield* (yield* Accounts).list;
    const sub = yield* hooks.store.create(account!, "routine", {}, true, NOW);
    yield* (yield* Transactions).record(account!, { ...STATEMENT, transactionCount: 1, transactions: [old] });
    assert.lengthOf(yield* hooks.store.history(sub, 10, 0), 1);
    return hooks;
  }).pipe(
    Effect.provide(
      Layer.merge(Webhooks.Live, ServicesLive).pipe(
        Layer.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: {
                FIO_TOKEN: "t".repeat(64),
                FIO_ACCOUNT_NAME: "Business",
                FIO_DB_PATH: ":memory:",
                FIO_SYNC_ON_STARTUP: "false",
                ...env,
              },
            }),
          ),
        ),
      ),
    ),
  );

describe("transaction subscriptions", () => {
  it.effect("starts a single scoped worker only with approved targets and a leased database", () =>
    Effect.gen(function* () {
      const env = {
        FIO_MCP_WEBHOOK_TARGETS: JSON.stringify([
          {
            name: "routine",
            url: "https://example.org/hook",
            accounts: ["Business"],
            signingSecretRef: "env:TEST_SIGNING",
            secretRef: "env:TEST_ROUTINE_KEY",
          },
        ]),
        TEST_ROUTINE_KEY: "fake-key",
      };
      assert.isNull(yield* configured({}));
      assert.instanceOf(yield* Effect.flip(configured({ ...env, FIO_CACHE_ENABLED: "false" })), ConfigError);
      const settings = yield* configured(env);
      assert.strictEqual(settings?.targets[0]?.name, "routine");
    }),
  );

  it.effect("delivers to a healthy receiver while another target is blocked", () =>
    Effect.gen(function* () {
      const { store, accounts, targets, sent } = yield* setup();
      const slow = { name: "slow", accounts: ["Business"], send: () => Effect.never, sendDetailed: () => Effect.never };
      const account = business("original");
      const blocked = yield* store.create(account, "slow", {}, true, NOW);
      const healthy = yield* store.create(account, "routine", {}, true, NOW);
      yield* store.ingest(
        blocked,
        Array.from({ length: 32 }, (_, i) => ({ id: i + 2, body: "slow" })),
        NOW,
      );
      yield* store.ingest(healthy, [{ id: 2, body: "healthy" }], NOW + 1000);
      yield* runWorker(makeWorker(store, [slow, ...targets], accounts, PLAINTEXT));
      yield* TestClock.adjust("3 seconds");
      assert.deepStrictEqual(sent, ["healthy"]);
    }).pipe(Effect.provide(memoryDatabase(SERVER_MIGRATIONS)), Effect.scoped),
  );

  it.effect("queues only newly persisted movements across filters, seals history and ignores backfills", () =>
    Effect.gen(function* () {
      const { tools, store, sent, commit, deliver } = yield* setup();
      yield* commit(old);
      const credit = yield* tools.create_transaction_subscription({ target: "routine", filter: { direction: "credit" } });
      const debit = yield* tools.create_transaction_subscription({ target: "routine", filter: { direction: "debit" } });
      // Even if a refresh evicts the baseline movement, its return must not fire a webhook.
      yield* (yield* SqlClient.SqlClient)`DELETE FROM transactions`;
      const rows = [old, tx(2, TODAY, 22, { comment: "private" }), tx(3, TODAY, -33), tx(4, "2026-01-02", 42)];
      yield* commit(...rows);
      yield* deliver;
      yield* commit(...rows);
      yield* deliver;
      assert.deepStrictEqual(sent.map((s) => JSON.parse(s).deliveryId).sort(), [`${credit.id}:2`, `${debit.id}:3`].sort());
      assert.include(sent.join(""), "private");
      for (const sub of yield* store.list()) {
        const [event] = yield* store.history(sub, 10, 0);
        assert.isTrue(event!.body.startsWith("v1."));
        assert.strictEqual(event?.attempts[0]?.status, 204);
      }
    }).pipe(Effect.provide(Layer.merge(memoryDatabase(SERVER_MIGRATIONS), LocalPrincipalLive))),
  );

  it.effect("delivers once across distinct tokens for one bank account in either sync order", () =>
    Effect.gen(function* () {
      const { tools, accounts, cache, commit, sent, deliver } = yield* setup();
      const other = toAccount(
        { name: "Business pay", token: Redacted.make("other"), accountNumber: undefined, currency: undefined },
        "pay",
      );
      yield* accounts.replace([business("original"), other]);
      const viaOther = (movement: typeof old, accountId = STATEMENT.info.accountId) =>
        cache.commit({
          accountName: other.name,
          tokenFingerprint: other.tokenFingerprint,
          fetchedAt: NOW,
          statement: { ...STATEMENT, info: { ...STATEMENT.info, accountId }, transactions: [movement], transactionCount: 1 },
        });
      yield* tools.create_transaction_subscription({ account: "Business", target: "routine" });
      yield* viaOther(old);
      yield* deliver;
      assert.isEmpty(sent); // Business is not yet verified.
      yield* commit(old);
      yield* deliver;
      assert.lengthOf(sent, 1);
      const second = tx(2, TODAY, 25);
      yield* viaOther(second);
      yield* deliver;
      assert.lengthOf(sent, 2); // No need to wait for the Business sync.
      yield* commit(second);
      const third = tx(3, TODAY, 40);
      yield* commit(third);
      yield* viaOther(third);
      yield* viaOther(tx(4, TODAY, 75), "99999");
      yield* deliver;
      assert.deepStrictEqual(
        sent.map((body) => {
          const event = JSON.parse(body);
          return [event.account, event.transaction.id];
        }),
        [
          ["Business", 1],
          ["Business", 2],
          ["Business", 3],
        ],
      );
    }).pipe(Effect.provide(Layer.merge(memoryDatabase(SERVER_MIGRATIONS), LocalPrincipalLive))),
  );

  it.effect("late verification excludes pre-creation and paused arrivals while preserving active windows", () =>
    Effect.gen(function* () {
      const { accounts, cache, commit, store, deliver, sent } = yield* setup();
      const other = toAccount(
        { name: "Business pay", token: Redacted.make("other"), accountNumber: undefined, currency: undefined },
        "pay",
      );
      yield* accounts.replace([business("original"), other]);
      const rows = [1, 2, 3, 4, 5].map((id) => tx(id, TODAY, 25));
      const viaOther = (index: number) =>
        cache.commit({
          accountName: other.name,
          tokenFingerprint: other.tokenFingerprint,
          fetchedAt: NOW + index * 100,
          statement: { ...STATEMENT, transactions: [rows[index]!], transactionCount: 1 },
        });
      yield* viaOther(0);
      const sub = yield* store.create(business("original"), "routine", {}, true, NOW + 50);
      yield* store.create(other, "routine", {}, true, NOW + 51);
      yield* viaOther(1);
      yield* setNow(NOW + 150);
      yield* store.update(sub, sub.target, {}, false);
      yield* viaOther(2);
      yield* setNow(NOW + 250);
      yield* store.update((yield* store.list())[0]!, sub.target, {}, true);
      yield* viaOther(3);
      yield* setNow(NOW + 350);
      yield* store.update((yield* store.list())[0]!, sub.target, {}, false);
      yield* viaOther(4);
      yield* setNow(NOW + 450);
      yield* store.update((yield* store.list())[0]!, sub.target, {}, true);
      yield* commit(...rows, tx(6, TODAY, 25));
      yield* deliver;
      const ids = (name: string) =>
        sent
          .map((body) => JSON.parse(body))
          .filter((event) => event.account === name)
          .map((event) => event.transaction.id)
          .sort();
      assert.deepStrictEqual(ids("Business"), [2, 4, 6]);
      assert.deepStrictEqual(ids("Business pay"), [2, 3, 4, 5, 6]);
    }).pipe(Effect.provide(memoryDatabase(SERVER_MIGRATIONS))),
  );

  it.effect("rolls back the cache when enqueue fails and retries on the next write", () =>
    Effect.gen(function* () {
      const { tools, commit, deliver, sent } = yield* setup();
      yield* tools.create_transaction_subscription({ target: "routine" });
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TRIGGER refused BEFORE INSERT ON fio_webhook_events BEGIN SELECT RAISE(ABORT,'refused'); END`;
      yield* Effect.flip(commit(old));
      assert.isEmpty(yield* sql`SELECT movement_id FROM transactions`);
      yield* sql`DROP TRIGGER refused`;
      yield* commit(old);
      yield* deliver;
      assert.lengthOf(sent, 1);
    }).pipe(Effect.provide(Layer.merge(memoryDatabase(SERVER_MIGRATIONS), LocalPrincipalLive))),
  );

  it.effect("checks grants and destinations, tests paused subscriptions and fences token replacement", () =>
    Effect.gen(function* () {
      const { tools, store, sent, accounts, commit, deliver } = yield* setup();
      assert.instanceOf(yield* Effect.flip(tools.create_transaction_subscription({ target: "other" })), InvalidInput);
      assert.instanceOf(
        yield* Effect.flip(
          tools
            .create_transaction_subscription({ target: "routine" })
            .pipe(Effect.provideService(CurrentPrincipal, NO_PRINCIPAL)),
        ),
        PermissionDenied,
      );
      const { id } = yield* tools.create_transaction_subscription({ target: "routine", enabled: false });
      assert.isString(id);
      const args = { id: String(id) };
      yield* commit(old);
      yield* tools.test_transaction_subscription(args);
      assert.isTrue(JSON.parse(sent[0] ?? "").test);
      yield* tools.update_transaction_subscription({ ...args, enabled: true });
      // Re-import after eviction must still skip the arrival from the paused period.
      yield* (yield* SqlClient.SqlClient)`DELETE FROM transactions`;
      yield* commit(old, tx(2, TODAY, 50));
      assert.strictEqual((yield* store.list())[0]?.pending, 1);
      yield* accounts.replace([business("replacement")]);
      yield* deliver;
      yield* commit(old, tx(2, TODAY, 50));
      assert.lengthOf(sent, 1);
      assert.deepStrictEqual((yield* tools.list_transaction_subscriptions({})).subscriptions, []);
      assert.instanceOf(yield* Effect.flip(tools.delete_transaction_subscription(args)), InvalidInput);
      yield* accounts.replace([business("original")]);
      yield* tools.delete_transaction_subscription(args);
      assert.isEmpty(yield* store.list());
    }).pipe(Effect.provide(Layer.merge(memoryDatabase(SERVER_MIGRATIONS), LocalPrincipalLive))),
  );
});
