import { assert, describe, it } from "@effect/vitest";
import { CurrentPrincipal, LocalPrincipalLive, NO_PRINCIPAL } from "@mcps/core/transport/principal.js";
import { ConfigProvider, Effect, Layer, Redacted, Ref } from "effect";
import { TestClock } from "effect/testing";
import { Accounts, makeAccounts, toAccount } from "../src/accounts.js";
import { ServicesLive } from "../src/app.js";
import { SERVER_MIGRATIONS } from "../src/cache/db.js";
import { PLAINTEXT } from "../src/cache/encryption.js";
import { ConfigError, InvalidInput, PermissionDenied, RateLimited } from "../src/errors.js";
import { FioApi } from "../src/fio-api.js";
import { makeWebhookHandlers, makeWebhookToolkit } from "../src/mcp/webhook-tools.js";
import { makeRateLimiter } from "../src/rate-limiter.js";
import { makeRedactor, Redactor } from "../src/redaction.js";
import { Webhooks } from "../src/webhooks/service.js";
import { makeWebhookStore } from "../src/webhooks/store.js";
import { makeWorker, runWorker } from "../src/webhooks/worker.js";
import { NOW, setNow, TODAY, tx } from "./support/cache.js";
import { memoryDatabase } from "./support/database.js";
import { fakeFio, STATEMENT } from "./support/fio-api.js";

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
      accounts: ["Business"],
      send: (body: string) =>
        Effect.sync(() => {
          sent.push(body);
          return true;
        }),
    },
  ];
  const store = yield* makeWebhookStore();
  const fake = yield* fakeFio(() => Effect.succeed({ ...STATEMENT, transactions: [old], transactionCount: 1 }));
  const fio = yield* FioApi.pipe(Effect.provide(fake.layer));
  const tools = yield* makeWebhookHandlers(makeWebhookToolkit(["Business"]), { store, targets }).pipe(
    Effect.provideService(FioApi, fio),
    Effect.provideService(Accounts, accounts),
    Effect.provideService(Redactor, makeRedactor([])),
  );
  const worker = makeWorker(store, targets, accounts, fio, { encrypt: true, dataKey: Redacted.make(new Uint8Array(32)) });
  return { tools, store, sent, fake, accounts, fio, targets, poll: worker.poll, deliver: Effect.all(worker.dispatchers) };
});

const configured = (env: Record<string, string>) =>
  Webhooks.pipe(
    Effect.provide(
      Webhooks.Live.pipe(
        Layer.provide(ServicesLive),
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
          { name: "routine", url: "https://example.org/hook", accounts: ["Business"], secretRef: "env:TEST_ROUTINE_KEY" },
        ]),
        TEST_ROUTINE_KEY: "fake-key",
      };
      assert.isNull(yield* configured({}));
      assert.instanceOf(yield* Effect.flip(configured({ ...env, FIO_CACHE_ENABLED: "false" })), ConfigError);
      assert.instanceOf(yield* Effect.flip(configured({ ...env, FIO_MCP_WEBHOOK_POLL_SECONDS: "30" })), ConfigError);
      const settings = yield* configured(env);
      assert.strictEqual(settings?.targets[0]?.name, "routine");
    }),
  );

  it.effect("leaves a slot for interactive requests and resumes polling and delivery after a failed round", () =>
    Effect.gen(function* () {
      const { accounts, store, targets, sent, fake, fio } = yield* setup();
      const account = business("original");
      yield* store.create(account, "routine", {}, true, TODAY, [], NOW);
      const limiter = yield* makeRateLimiter({ intervalMs: 30_000, maxWaitMs: 25_000 });
      const paced = {
        ...fio,
        periods: (...args: Parameters<typeof fio.periods>) =>
          limiter.run(account.tokenFingerprint, "background", fio.periods(...args)),
      };
      yield* fake.setScript(() => Effect.fail(new RateLimited({ retryAfterSeconds: 30, reason: "409" })));
      yield* runWorker(makeWorker(store, targets, accounts, paced, PLAINTEXT, 60));
      yield* TestClock.adjust("32 seconds");
      assert.isTrue((yield* store.list())[0]?.pollFailed);
      assert.strictEqual(yield* limiter.run(account.tokenFingerprint, "interactive", Effect.succeed("ok")), "ok");
      yield* fake.setScript(() => Effect.succeed({ ...STATEMENT, transactions: [old], transactionCount: 1 }));
      yield* TestClock.adjust("87 seconds");
      assert.lengthOf(yield* Ref.get(fake.calls), 1);
      yield* TestClock.adjust("5 seconds");
      assert.lengthOf(yield* Ref.get(fake.calls), 2);
      assert.lengthOf(sent, 1);
      assert.strictEqual((yield* store.list())[0]?.pollFailures, 0);
      // The successful round at 120 s must leave the 150 s slot free as well.
      yield* TestClock.adjust("28 seconds");
      assert.strictEqual(yield* limiter.run(account.tokenFingerprint, "interactive", Effect.succeed("ok")), "ok");
      assert.lengthOf(yield* Ref.get(fake.calls), 2);
    }).pipe(Effect.provide(memoryDatabase(SERVER_MIGRATIONS)), Effect.scoped),
  );

  it.effect("catches up a long outage in overlapping windows without skipping a day", () =>
    Effect.gen(function* () {
      const { store, poll, fake } = yield* setup();
      yield* store.create(business("original"), "routine", {}, true, "2026-08-23", [], NOW);
      yield* poll;
      assert.strictEqual((yield* store.list())[0]?.lastDay, "2026-09-15");
      yield* poll;
      assert.deepStrictEqual(
        (yield* Ref.get(fake.calls)).map(({ from, to }) => [from, to]),
        [
          ["2026-08-17", "2026-09-15"],
          ["2026-09-09", "2026-10-08"],
        ],
      );
    }).pipe(Effect.provide(memoryDatabase(SERVER_MIGRATIONS))),
  );

  it.effect("delivers to a healthy receiver while another target is blocked", () =>
    Effect.gen(function* () {
      const { store, accounts, targets, sent, fio } = yield* setup();
      const slow = { name: "slow", accounts: ["Business"], send: () => Effect.never };
      const account = business("original");
      const blocked = yield* store.create(account, "slow", {}, true, TODAY, [1], NOW);
      const healthy = yield* store.create(account, "routine", {}, true, TODAY, [1], NOW);
      yield* store.ingest(
        blocked,
        TODAY,
        Array.from({ length: 32 }, (_, i) => ({ id: i + 2, body: "slow" })),
        NOW,
      );
      yield* store.ingest(healthy, TODAY, [{ id: 2, body: "healthy" }], NOW + 1000);
      yield* runWorker(makeWorker(store, [slow, ...targets], accounts, fio, PLAINTEXT));
      yield* TestClock.adjust("3 seconds");
      assert.deepStrictEqual(sent, ["healthy"]);
    }).pipe(Effect.provide(memoryDatabase(SERVER_MIGRATIONS)), Effect.scoped),
  );

  it.effect("shares a poll across filters and rejects an incomplete snapshot without advancing", () =>
    Effect.gen(function* () {
      const { tools, store, sent, fake, poll, deliver } = yield* setup();
      const credit = yield* tools.create_transaction_subscription({ target: "routine", filter: { direction: "credit" } });
      const debit = yield* tools.create_transaction_subscription({ target: "routine", filter: { direction: "debit" } });
      yield* setNow(NOW + 86400000);
      yield* fake.setScript(() =>
        Effect.succeed({ ...STATEMENT, transactions: [{ ...old, id: null }], transactionCount: 1 }),
      );
      yield* poll;
      for (const sub of yield* store.list()) assert.deepInclude(sub, { lastDay: TODAY, pollFailed: true });
      yield* setNow(NOW + 86400000 + 240000);
      const rows = [old, tx(2, TODAY, 22), tx(3, TODAY, -33)];
      yield* fake.setScript(() => Effect.succeed({ ...STATEMENT, transactions: rows, transactionCount: rows.length }));
      yield* poll;
      yield* deliver;
      assert.deepStrictEqual(
        (yield* Ref.get(fake.calls)).map((c) => c.priority),
        [undefined, undefined, "background", "background"],
      );
      assert.deepStrictEqual(sent.map((s) => JSON.parse(s).deliveryId).sort(), [`${credit.id}:2`, `${debit.id}:3`].sort());
    }).pipe(Effect.provide(Layer.merge(memoryDatabase(SERVER_MIGRATIONS), LocalPrincipalLive))),
  );
  it.effect(
    "baselines, retries failed polls without losing downtime, seals pending bodies and delivers each new match once",
    () =>
      Effect.gen(function* () {
        const { tools, store, sent, fake, poll, deliver } = yield* setup();
        const { id } = yield* tools.create_transaction_subscription({ target: "routine", filter: { direction: "credit" } });
        yield* fake.setScript(() => Effect.fail(new RateLimited({ retryAfterSeconds: 30, reason: "409" })));
        yield* setNow(NOW + 10 * 86400000);
        yield* poll;
        assert.deepInclude((yield* store.list())[0], { pollFailed: true, lastDay: TODAY });
        yield* setNow(NOW + 10 * 86400000 + 240000);
        yield* fake.setScript(() =>
          Effect.succeed({
            ...STATEMENT,
            transactions: [old, tx(2, "2026-10-25", 25, { comment: "private" }), tx(3, "2026-10-26", -2)],
            transactionCount: 3,
          }),
        );
        yield* poll;
        const calls = yield* Ref.get(fake.calls);
        assert.deepInclude(calls[2], { from: "2026-10-16", to: "2026-11-01", priority: "background" });
        assert.notInclude(JSON.stringify(yield* store.due(NOW + 10 * 86400000 + 240000, 10)), "private");
        yield* deliver;
        yield* poll;
        yield* deliver;
        assert.lengthOf(sent, 1);
        const event = JSON.parse(sent[0] ?? "");
        assert.deepInclude(event, { subscriptionId: id, account: "Business", test: false });
        assert.deepInclude(event.transaction, { id: 2, comment: "private" });
      }).pipe(Effect.provide(Layer.merge(memoryDatabase(SERVER_MIGRATIONS), LocalPrincipalLive))),
  );

  it.effect("checks grants and destinations, tests paused subscriptions and fences token replacement", () =>
    Effect.gen(function* () {
      const { tools, store, sent, fake, accounts, poll, deliver } = yield* setup();
      assert.instanceOf(yield* Effect.flip(tools.create_transaction_subscription({ target: "other" })), InvalidInput);
      assert.instanceOf(
        yield* Effect.flip(
          tools
            .create_transaction_subscription({ target: "routine" })
            .pipe(Effect.provideService(CurrentPrincipal, NO_PRINCIPAL)),
        ),
        PermissionDenied,
      );
      assert.isEmpty(yield* Ref.get(fake.calls));
      const { id } = yield* tools.create_transaction_subscription({ target: "routine", enabled: false });
      assert.isString(id);
      const args = { id: String(id) };
      yield* poll;
      yield* tools.test_transaction_subscription(args);
      assert.isTrue(JSON.parse(sent[0] ?? "").test);
      yield* tools.update_transaction_subscription({ ...args, enabled: true });
      yield* fake.setScript(() => Effect.succeed({ ...STATEMENT, transactionCount: 1, transactions: [tx(2, TODAY, 50)] }));
      yield* poll;
      assert.strictEqual((yield* store.list())[0]?.pending, 1);
      yield* accounts.replace([business("replacement")]);
      yield* deliver;
      yield* poll;
      assert.lengthOf(sent, 1);
      assert.lengthOf(yield* Ref.get(fake.calls), 2);
      assert.deepStrictEqual((yield* tools.list_transaction_subscriptions({})).subscriptions, []);
      assert.instanceOf(yield* Effect.flip(tools.delete_transaction_subscription(args)), InvalidInput);
      yield* accounts.replace([business("original")]);
      yield* tools.delete_transaction_subscription(args);
      assert.isEmpty(yield* store.list());
    }).pipe(Effect.provide(Layer.merge(memoryDatabase(SERVER_MIGRATIONS), LocalPrincipalLive))),
  );
});
