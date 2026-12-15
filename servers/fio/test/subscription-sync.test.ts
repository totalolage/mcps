import { assert, describe, it } from "@effect/vitest";
import { LOCAL_PRINCIPAL } from "@mcps/core/transport/principal.js";
import { Clock, Deferred, Effect, Fiber, Layer, Ref } from "effect";
import { TestClock } from "effect/testing";
import { Accounts } from "../src/accounts.js";
import { SERVER_MIGRATIONS } from "../src/cache/db.js";
import { PLAINTEXT } from "../src/cache/encryption.js";
import { CacheSyncLive, Transactions } from "../src/cache/service.js";
import { FioServerError } from "../src/errors.js";
import { makePaymentEvents } from "../src/mcp/payment-events.js";
import { makeRateLimiter } from "../src/rate-limiter.js";
import { Webhooks } from "../src/webhooks/service.js";
import { makeWebhookStore } from "../src/webhooks/store.js";
import { makeWorker } from "../src/webhooks/worker.js";
import { account, cacheLayer, config, NOW, setNow, settle, statement, TODAY, tx } from "./support/cache.js";
import { seededConfig } from "./support/config.js";
import { memoryDatabase } from "./support/database.js";
import { fakeFio, type PeriodsScript } from "./support/fio-api.js";

const answer: PeriodsScript = ({ from, to }, n) => Effect.succeed(statement(from, to, [tx(n + 1, TODAY, 100)]));
const hooks = Layer.effect(
  Webhooks,
  Effect.gen(function* () {
    const store = yield* makeWebhookStore();
    const targets = [
      {
        name: "routine",
        accounts: ["main"],
        send: () => Effect.succeed(true),
        sendDetailed: () => Effect.succeed({ ok: true, status: 204, error: null }),
      },
    ];
    const { onCommit } = makeWorker(store, targets, yield* Accounts, PLAINTEXT);
    return { store, targets, onCommit };
  }),
);

describe("subscription-driven polling", () => {
  it.effect("shares one clock across real cache commits, webhooks and live MCP filters and goes idle after release", () =>
    Effect.gen(function* () {
      yield* setNow();
      const fio = yield* fakeFio(answer);
      const cfg = { ...config(), rateLimitIntervalMs: 45_000 };
      const services = Transactions.Default.pipe(
        Layer.provideMerge(hooks),
        Layer.provideMerge(Layer.mergeAll(Accounts.Default, memoryDatabase(SERVER_MIGRATIONS), fio.layer)),
        Layer.provideMerge(seededConfig(cfg)),
      );
      yield* Effect.gen(function* () {
        const settings = yield* Webhooks;
        assert.isNotNull(settings);
        const store = settings!.store;
        const acc = yield* account();
        const sub = yield* store.create(acc, "routine", {}, true, NOW);
        yield* TestClock.adjust("2 seconds");
        assert.lengthOf(yield* Ref.get(fio.calls), 1);
        const events = yield* makePaymentEvents();
        yield* Effect.scoped(
          Effect.gen(function* () {
            const a = yield* events.open("fio://payments/main", LOCAL_PRINCIPAL);
            const b = yield* events.open("fio://payments/main?direction=in", LOCAL_PRINCIPAL);
            const changed = yield* a.watch;
            const alsoChanged = yield* b.watch;
            assert.lengthOf(yield* a.read, 1);
            yield* TestClock.adjust("87 seconds");
            assert.lengthOf(yield* Ref.get(fio.calls), 1);
            yield* TestClock.adjust("3 seconds");
            assert.lengthOf(yield* Ref.get(fio.calls), 2);
            yield* changed;
            yield* alsoChanged;
            assert.lengthOf(yield* store.history(sub, 10, 0), 2);
            assert.isTrue(yield* store.update(sub, sub.target, {}, false));
            yield* TestClock.adjust("90 seconds");
            assert.lengthOf(yield* Ref.get(fio.calls), 3);
            assert.lengthOf(yield* store.history(sub, 10, 0), 2);
          }),
        );
        yield* TestClock.adjust("3 minutes");
        assert.lengthOf(yield* Ref.get(fio.calls), 3);
        const paused = (yield* store.list())[0]!;
        assert.isTrue(yield* store.update(paused, paused.target, {}, true));
        yield* TestClock.adjust("2 seconds");
        assert.lengthOf(yield* Ref.get(fio.calls), 4);
        yield* store.remove((yield* store.list())[0]!);
        yield* TestClock.adjust("2 minutes");
        assert.lengthOf(yield* Ref.get(fio.calls), 4);
      }).pipe(Effect.provide(CacheSyncLive.pipe(Layer.provideMerge(services))));
    }),
  );

  it.effect("resets the next poll only after a live current read and reuses the result", () =>
    Effect.gen(function* () {
      yield* setNow();
      const fio = yield* fakeFio(answer);
      yield* Effect.gen(function* () {
        const cache = yield* Transactions;
        const acc = yield* account();
        yield* Effect.asVoid(cache.subscriptions.watch(acc));
        yield* cache.subscriptions.read(acc);
        yield* TestClock.adjust("20 seconds");
        const today = { from: TODAY, to: TODAY };
        yield* cache.transactions(acc, today, "fio");
        assert.strictEqual((yield* cache.subscriptions.read(acc))[0]?.id, 2);
        yield* TestClock.adjust("39 seconds");
        yield* cache.transactions(acc, today, "auto");
        yield* cache.transactions(acc, { from: "2026-10-19", to: "2026-10-19" }, "fio");
        yield* TestClock.adjust("20 seconds");
        assert.lengthOf(yield* Ref.get(fio.calls), 3);
        yield* TestClock.adjust("1 second");
        assert.lengthOf(yield* Ref.get(fio.calls), 4);
      }).pipe(Effect.scoped, Effect.provide(cacheLayer(config(), fio.layer)));
    }),
  );

  it.effect("coalesces a matching interactive read with an in-flight poll", () =>
    Effect.gen(function* () {
      yield* setNow();
      const gate = yield* Deferred.make<void>();
      const limiter = yield* makeRateLimiter({ intervalMs: 30000, maxWaitMs: 30000 });
      let starts = 0;
      const fio = yield* fakeFio((call, n) =>
        limiter.run(
          "token",
          call.priority === "background" ? "background" : "interactive",
          Effect.gen(function* () {
            starts++;
            yield* Deferred.await(gate);
            return yield* answer(call, n);
          }),
        ),
      );
      yield* Effect.gen(function* () {
        const cache = yield* Transactions;
        const acc = yield* account();
        yield* Effect.asVoid(cache.subscriptions.watch(acc));
        yield* settle;
        const live = yield* Effect.forkChild(cache.transactions(acc, { from: "2026-10-16", to: TODAY }, "fio"));
        yield* settle;
        assert.strictEqual(starts, 1);
        yield* Deferred.succeed(gate, undefined);
        assert.lengthOf((yield* Fiber.join(live)).transactions, 1);
        assert.lengthOf(yield* cache.subscriptions.read(acc), 1);
        yield* TestClock.adjust("30 seconds");
        assert.strictEqual(starts, 1);
      }).pipe(Effect.scoped, Effect.provide(cacheLayer(config(), fio.layer)));
    }),
  );

  it.effect("does not inherit a queued poll's unlimited wait for the same dates", () =>
    Effect.gen(function* () {
      yield* setNow();
      const limiter = yield* makeRateLimiter({ intervalMs: 30000, maxWaitMs: 30000 });
      const fio = yield* fakeFio((call, n) =>
        limiter.run("token", call.priority === "background" ? "background" : "interactive", answer(call, n)),
      );
      yield* Effect.gen(function* () {
        const cache = yield* Transactions;
        const acc = yield* account();
        yield* Effect.asVoid(cache.subscriptions.watch(acc));
        yield* cache.subscriptions.read(acc);
        yield* TestClock.adjust("59 seconds");
        yield* limiter.run("token", "interactive", Effect.void);
        const waiting = yield* Effect.forkChild(limiter.run("token", "interactive", Effect.void));
        yield* TestClock.adjust("2 seconds");
        assert.lengthOf(yield* Ref.get(fio.calls), 2);
        const failure = yield* Effect.flip(cache.transactions(acc, { from: "2026-10-16", to: TODAY }, "fio"));
        assert.strictEqual(failure._tag, "RateLimited");
        yield* TestClock.adjust("58 seconds");
        yield* Fiber.join(waiting);
        assert.strictEqual((yield* cache.subscriptions.read(acc))[0]?.id, 2);
      }).pipe(Effect.scoped, Effect.provide(cacheLayer(config(), fio.layer)));
    }),
  );

  it.effect("restarts an existing listener after token reinstatement", () =>
    Effect.gen(function* () {
      yield* setNow();
      const fio = yield* fakeFio(answer);
      yield* Effect.gen(function* () {
        const cache = yield* Transactions;
        const acc = yield* account();
        const changed = yield* cache.subscriptions.watch(acc);
        yield* changed;
        yield* cache.retire(acc.tokenFingerprint);
        yield* TestClock.adjust("2 minutes");
        assert.lengthOf(yield* Ref.get(fio.calls), 1);
        yield* cache.reinstate(acc.tokenFingerprint);
        yield* changed;
        assert.strictEqual((yield* cache.subscriptions.read(acc))[0]?.id, 2);
      }).pipe(Effect.scoped, Effect.provide(cacheLayer(config(), fio.layer)));
    }),
  );

  it.effect("keeps configured periodic history overlap while subscribed and after disconnect", () =>
    Effect.gen(function* () {
      yield* setNow();
      const fio = yield* fakeFio(answer);
      const cfg = config({ cache: { syncIntervalMinutes: 5 } });
      yield* Effect.gen(function* () {
        const cache = yield* Transactions;
        const acc = yield* account();
        yield* cache.transactions(acc, { from: "2026-10-01", to: TODAY }, "fio");
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* Effect.asVoid(cache.subscriptions.watch(acc));
            yield* TestClock.adjust("5 minutes");
            assert.deepStrictEqual(
              (yield* Ref.get(fio.calls)).map((c) => c.from),
              ["2026-10-01", ...Array(4).fill("2026-10-16"), "2026-10-12"],
            );
          }),
        );
        yield* TestClock.adjust("5 minutes");
        const calls = yield* Ref.get(fio.calls);
        assert.lengthOf(calls, 7);
        assert.strictEqual(calls.at(-1)?.from, "2026-10-12");
      }).pipe(Effect.provide(CacheSyncLive.pipe(Layer.provideMerge(cacheLayer(cfg, fio.layer)))));
    }),
  );

  it.effect("backs off repeated failures and restores the ordinary interval after recovery", () =>
    Effect.gen(function* () {
      yield* setNow();
      const fio = yield* fakeFio((call, n) =>
        n < 2 ? Effect.fail(new FioServerError({ status: 503, excerpt: "offline" })) : answer(call, n),
      );
      yield* Effect.gen(function* () {
        const cache = yield* Transactions;
        const acc = yield* account();
        yield* cache.subscriptions.setWebhooks(new Set([acc.tokenFingerprint]));
        yield* TestClock.adjust("119 seconds");
        assert.lengthOf(yield* Ref.get(fio.calls), 1);
        yield* TestClock.adjust("240 seconds");
        assert.lengthOf(yield* Ref.get(fio.calls), 2);
        yield* TestClock.adjust("1 second");
        assert.lengthOf(yield* Ref.get(fio.calls), 3);
        yield* TestClock.adjust("1 minute");
        assert.lengthOf(yield* Ref.get(fio.calls), 4);
      }).pipe(Effect.provide(cacheLayer(config(), fio.layer)));
    }),
  );
  it.effect("leaves the middle slot for interactive work and drops a queued poll after a live refresh", () =>
    Effect.gen(function* () {
      yield* setNow();
      const limiter = yield* makeRateLimiter({ intervalMs: 30_000, maxWaitMs: 30_000 });
      const starts: number[] = [];
      const record = Clock.currentTimeMillis.pipe(Effect.map((now) => starts.push(now - NOW)));
      const fio = yield* fakeFio((call, n) =>
        limiter.run(
          "token",
          call.priority === "background" ? "background" : "interactive",
          Effect.andThen(record, answer(call, n)),
        ),
      );
      yield* Effect.gen(function* () {
        const cache = yield* Transactions;
        const acc = yield* account();
        yield* Effect.asVoid(cache.subscriptions.watch(acc));
        yield* cache.subscriptions.read(acc);
        const interactive = yield* Effect.forkChild(limiter.run("token", "interactive", record));
        yield* TestClock.adjust("30 seconds");
        yield* Fiber.join(interactive);
        yield* TestClock.adjust("29 seconds");
        const refresh = yield* Effect.forkChild(cache.transactions(acc, { from: TODAY, to: TODAY }, "fio"));
        yield* TestClock.adjust("1 second");
        yield* Fiber.join(refresh);
        yield* TestClock.adjust("59 seconds");
        assert.deepStrictEqual(starts, [0, 30_000, 60_000]);
        yield* TestClock.adjust("1 second");
        assert.deepStrictEqual(starts, [0, 30_000, 60_000, 120_000]);
      }).pipe(Effect.scoped, Effect.provide(cacheLayer(config(), fio.layer)));
    }),
  );
});
