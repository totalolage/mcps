import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { Accounts } from "../src/accounts.js";
import { makeAccountAdmin } from "../src/admin/accounts.js";
import { makeProbeWorker } from "../src/admin/probe-worker.js";
import { SERVER_MIGRATIONS } from "../src/cache/db.js";
import { Transactions } from "../src/cache/service.js";
import { accountSeedOf } from "../src/config.js";
import { PaymentControls } from "../src/payment-controls.js";
import { PaymentLedger } from "../src/payment-ledger.js";
import { RateLimiter } from "../src/rate-limiter.js";
import { RedactorDefault } from "../src/redaction.js";
import { IMPORT_ERROR_XML, IMPORT_OK_XML, IMPORT_PERMISSION_XML } from "./fixtures.js";
import { account, config, setNow, statement, TOKEN_A, TOKEN_B } from "./support/cache.js";
import { seededConfig } from "./support/config.js";
import { testDatabase } from "./support/database.js";
import { fakeFio } from "./support/fio-api.js";

const key = Redacted.make(new Uint8Array(32).fill(7));
const target = "123456789/0300";
const setup = Effect.fnUntraced(function* (response = IMPORT_OK_XML) {
  yield* setNow();
  const cfg = config();
  const uploads: string[] = [];
  const fio = yield* fakeFio(({ from, to }) => Effect.succeed(statement(from, to, [])), {
    importXml: (_, xml) =>
      Effect.sync(() => {
        uploads.push(xml);
        return response;
      }),
  });
  const layer = Layer.merge(Transactions.Default, PaymentControls.Default).pipe(
    Layer.provideMerge(PaymentLedger.Default),
    Layer.provideMerge(Accounts.stored(key, accountSeedOf(cfg.accounts))),
    Layer.provideMerge(testDatabase(":memory:", SERVER_MIGRATIONS)),
    Layer.provideMerge(Layer.mergeAll(RedactorDefault, fio.layer, RateLimiter.Default)),
    Layer.provideMerge(seededConfig(cfg)),
  );
  return { uploads, layer };
});

describe("automatic payment checks", () => {
  it.effect("schedules only future token edits and submits one audited order across restarts", () =>
    Effect.gen(function* () {
      const { uploads, layer } = yield* setup();
      yield* Effect.gen(function* () {
        const admin = yield* makeAccountAdmin(key);
        const worker = yield* makeProbeWorker(admin);
        const id = (yield* account("main")).id;
        yield* admin.setTarget(target);
        yield* TestClock.adjust("6 minutes");
        yield* worker.run;
        assert.lengthOf(uploads, 0);
        yield* admin.rotate(id, TOKEN_B, target);
        yield* TestClock.adjust("299 seconds");
        yield* worker.run;
        assert.lengthOf(uploads, 0);
        const restarted = yield* makeProbeWorker(yield* makeAccountAdmin(key));
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* Effect.forkScoped(restarted.loop);
            yield* TestClock.adjust("6 seconds");
            assert.lengthOf(uploads, 1);
          }),
        );
        yield* worker.run;
        assert.lengthOf(uploads, 1);
        const rows = yield* (yield* PaymentControls).listAudit({ limit: 10 });
        assert.lengthOf(rows, 1);
        assert.strictEqual(rows[0]?.outcome, "accepted");
        assert.strictEqual(rows[0]?.payees[0]?.payee, target);
        assert.strictEqual(rows[0]?.payees[0]?.amount, 0.01);
        assert.deepStrictEqual([...(yield* admin.probes.statuses).values()], ["accepted"]);
        yield* admin.rotate(id, TOKEN_B, target);
        yield* TestClock.adjust("6 minutes");
        yield* worker.run;
        assert.lengthOf(uploads, 1);
      }).pipe(Effect.provide(layer));
    }),
  );
  for (const [response, outcome] of [
    [IMPORT_ERROR_XML, "rejected"],
    [IMPORT_PERMISSION_XML, "denied"],
  ] as const) {
    it.effect(`records a ${outcome} bank result without claiming payment rights`, () =>
      Effect.gen(function* () {
        const { uploads, layer } = yield* setup(response);
        yield* Effect.gen(function* () {
          const admin = yield* makeAccountAdmin(key);
          const worker = yield* makeProbeWorker(admin);
          yield* admin.setTarget(target);
          yield* admin.add({ name: "new", token: TOKEN_B, accountNumber: undefined, currency: undefined }, target);
          yield* TestClock.adjust("5 minutes");
          yield* worker.run;
          yield* worker.run;
          assert.lengthOf(uploads, 1);
          assert.deepStrictEqual([...(yield* admin.probes.statuses).values()], [outcome]);
        }).pipe(Effect.provide(layer));
      }),
    );
  }
  it.effect("restarts the activation delay after removal and ignores stale jobs for the previous account", () =>
    Effect.gen(function* () {
      const { uploads, layer } = yield* setup();
      yield* Effect.gen(function* () {
        const admin = yield* makeAccountAdmin(key);
        const worker = yield* makeProbeWorker(admin);
        yield* admin.setTarget(target);
        yield* admin.rotate((yield* account("main")).id, TOKEN_B, target);
        const [old] = yield* admin.probes.due(Number.MAX_SAFE_INTEGER);
        yield* TestClock.adjust("4 minutes");
        yield* admin.remove((yield* account("main")).id, false);
        yield* admin.add({ name: "again", token: TOKEN_B, accountNumber: undefined, currency: undefined }, target);
        yield* TestClock.adjust("1 minute");
        yield* admin.probes.skip(old!);
        assert.isUndefined(yield* admin.probes.claim(old!));
        yield* worker.run;
        assert.lengthOf(uploads, 0);
        yield* TestClock.adjust("4 minutes");
        yield* worker.run;
        assert.lengthOf(uploads, 1);
      }).pipe(Effect.provide(layer));
    }),
  );
  it.effect("allows another token change after cancellation but never repeats an accepted test", () =>
    Effect.gen(function* () {
      const { uploads, layer } = yield* setup();
      yield* Effect.gen(function* () {
        const admin = yield* makeAccountAdmin(key);
        const worker = yield* makeProbeWorker(admin);
        const id = (yield* account("main")).id;
        yield* admin.setTarget("987654321/2010");
        yield* admin.rotate(id, TOKEN_B, "987654321/2010");
        yield* admin.setTarget(target);
        for (const count of [1, 2]) {
          yield* admin.rotate(id, TOKEN_A, target);
          yield* admin.rotate(id, TOKEN_B, target);
          yield* TestClock.adjust("5 minutes");
          yield* worker.run;
          assert.lengthOf(uploads, 1, `cycle ${count}`);
        }
        assert.strictEqual((yield* (yield* PaymentControls).listAudit({ limit: 10 }))[0]?.payees[0]?.payee, target);
      }).pipe(Effect.provide(layer));
    }),
  );
  it.effect("skips removed accounts, mismatched payers and overdue jobs", () =>
    Effect.gen(function* () {
      const { uploads, layer } = yield* setup();
      yield* Effect.gen(function* () {
        const admin = yield* makeAccountAdmin(key);
        const worker = yield* makeProbeWorker(admin);
        yield* admin.setTarget(target);
        yield* admin.rotate((yield* account("main")).id, TOKEN_B, target);
        yield* admin.remove((yield* account("main")).id, false);
        yield* admin.add({ name: "wrong", token: "w".repeat(64), accountNumber: "999999999", currency: undefined }, target);
        yield* TestClock.adjust("5 minutes");
        yield* worker.run;
        yield* admin.add({ name: "late", token: "l".repeat(64), accountNumber: undefined, currency: undefined }, target);
        yield* TestClock.adjust("65 minutes");
        yield* worker.run;
        assert.lengthOf(uploads, 0);
        assert.deepStrictEqual([...(yield* admin.probes.statuses).values()], ["skipped", "skipped"]);
      }).pipe(Effect.provide(layer));
    }),
  );
  it.effect("cancels changed destinations, ignores stale forms and never repeats an uncertain upload", () =>
    Effect.gen(function* () {
      const { uploads, layer } = yield* setup();
      yield* Effect.gen(function* () {
        const admin = yield* makeAccountAdmin(key);
        const worker = yield* makeProbeWorker(admin);
        const id = (yield* account("main")).id;
        yield* admin.setTarget(target);
        yield* admin.rotate(id, TOKEN_B, target);
        yield* admin.setTarget("987654321/2010");
        yield* admin.rotate(id, TOKEN_A, target);
        yield* TestClock.adjust("6 minutes");
        yield* worker.run;
        assert.lengthOf(uploads, 0);
        yield* admin.setTarget(target);
        yield* admin.add({ name: "new", token: "x".repeat(64), accountNumber: undefined, currency: undefined }, target);
        yield* TestClock.adjust("6 minutes");
        const [job] = yield* admin.probes.due(Number.MAX_SAFE_INTEGER);
        assert.strictEqual(yield* admin.probes.claim(job!), target);
        yield* admin.probes.uploading(
          job!,
          Effect.gen(function* () {
            assert.deepStrictEqual([...(yield* admin.probes.statuses).values()], ["uploading"]);
            return "unknown" as const;
          }).pipe(Effect.orDie),
        );
        yield* admin.remove((yield* account("new")).id, false);
        yield* admin.add({ name: "again", token: "x".repeat(64), accountNumber: undefined, currency: undefined }, target);
        yield* TestClock.adjust("6 minutes");
        yield* worker.run;
        assert.lengthOf(uploads, 0);
        assert.deepStrictEqual([...(yield* admin.probes.statuses).values()], ["unknown"]);
      }).pipe(Effect.provide(layer));
    }),
  );
});
