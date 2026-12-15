import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { toAccount } from "../src/accounts.js";
import { SERVER_MIGRATIONS } from "../src/cache/db.js";
import type { Filter } from "../src/webhooks/model.js";
import { backoff, MAX_ATTEMPTS, makeWebhookStore, type WebhookStore } from "../src/webhooks/store.js";
import { memoryDatabase, testDatabase } from "./support/database.js";

const account = toAccount(
  { name: "main", token: Redacted.make("fake-webhook"), accountNumber: undefined, currency: undefined },
  "acct_1",
);
const filter: Filter = { direction: "credit" };
const DAY = "2026-12-01";
const T0 = 1_000_000;

const openStore = makeWebhookStore();

/** Runs `use` on a fresh store over its own connection to `file`, as a restarted process would. */
const withFile = <A, E, R>(file: string, use: (store: WebhookStore) => Effect.Effect<A, E, R>) =>
  openStore.pipe(Effect.flatMap(use), Effect.provide(testDatabase(file, SERVER_MIGRATIONS)), Effect.scoped);

const memory = <A, E, R>(use: (store: WebhookStore) => Effect.Effect<A, E, R>) =>
  openStore.pipe(Effect.flatMap(use), Effect.provide(memoryDatabase(SERVER_MIGRATIONS)), Effect.scoped);

describe("webhook store", () => {
  it.effect("dedupes baseline and ingested movements across a restart", () =>
    Effect.gen(function* () {
      const file = join(mkdtempSync(join(tmpdir(), "fio-webhooks-")), "fio.sqlite");
      const id = yield* withFile(file, (store) =>
        Effect.gen(function* () {
          const sub = yield* store.create(account, "target-a", filter, true, DAY, [1, 2], T0);
          assert.isTrue(
            yield* store.ingest(
              sub,
              "2026-12-02",
              [
                { id: 1, body: "one" },
                { id: 3, body: "three" },
                { id: 4, body: null },
              ],
              T0 + 1,
            ),
          );
          return sub.id;
        }),
      );
      yield* withFile(file, (store) =>
        Effect.gen(function* () {
          const [sub] = yield* store.list();
          assert.strictEqual(sub?.id, id);
          assert.strictEqual(sub?.lastDay, "2026-12-02");
          assert.strictEqual(sub?.pending, 1);
          assert.deepStrictEqual(sub?.filter, filter);
          // Redelivered by FIO after the restart: nothing new is queued.
          assert.isTrue(
            yield* store.ingest(
              sub!,
              "2026-12-02",
              [
                { id: 2, body: "two" },
                { id: 3, body: "again" },
                { id: 4, body: "four" },
              ],
              T0 + 2,
            ),
          );
          const due = yield* store.due(T0 + 2, 10);
          assert.deepStrictEqual(due, [{ subscriptionId: id, id: 3, body: "three", attempts: 0 }]);
        }),
      );
    }),
  );

  it.effect("retries with backoff across a restart, then gives up after the last attempt", () =>
    Effect.gen(function* () {
      const file = join(mkdtempSync(join(tmpdir(), "fio-webhooks-")), "fio.sqlite");
      let now = T0;
      yield* withFile(file, (store) =>
        Effect.gen(function* () {
          const sub = yield* store.create(account, "target-a", filter, true, DAY, [], now);
          yield* store.ingest(sub, DAY, [{ id: 7, body: "seven" }], now);
          const [delivery] = yield* store.due(now, 10);
          assert.isTrue(yield* store.finish(delivery!, false, now));
          // Finishing the same attempt twice is refused.
          assert.isFalse(yield* store.finish(delivery!, false, now));
          assert.deepStrictEqual(yield* store.due(now + backoff(1) - 1, 10), []);
        }),
      );
      for (let attempt = 1; attempt < MAX_ATTEMPTS; attempt++) {
        now += backoff(attempt);
        yield* withFile(file, (store) =>
          Effect.gen(function* () {
            const [delivery] = yield* store.due(now, 10);
            assert.strictEqual(delivery?.attempts, attempt);
            assert.isTrue(yield* store.finish(delivery!, false, now));
          }),
        );
      }
      yield* withFile(file, (store) =>
        Effect.gen(function* () {
          assert.deepStrictEqual(yield* store.due(now + 365 * 86_400_000, 10), []);
          const [sub] = yield* store.list();
          assert.strictEqual(sub?.pending, 0);
          assert.strictEqual(sub?.dead, 1);
        }),
      );
    }),
  );

  it.effect("marks deliveries delivered and never offers them again", () =>
    memory((store) =>
      Effect.gen(function* () {
        const sub = yield* store.create(account, "target-a", filter, true, DAY, [], T0);
        yield* store.ingest(
          sub,
          DAY,
          [
            { id: 1, body: "one" },
            { id: 2, body: "two" },
          ],
          T0,
        );
        assert.lengthOf(yield* store.due(T0, 1), 1);
        const due = yield* store.due(T0, 10);
        assert.isTrue(yield* store.finish(due[0]!, true, T0));
        assert.deepStrictEqual(
          (yield* store.due(T0, 10)).map((d) => d.id),
          [2],
        );
        assert.isFalse(yield* store.finish(due[0]!, false, T0));
      }),
    ),
  );

  it.effect("guards writes by revision and keeps the target while deliveries are pending", () =>
    memory((store) =>
      Effect.gen(function* () {
        const sub = yield* store.create(account, "target-a", filter, true, DAY, [], T0);
        yield* store.ingest(sub, DAY, [{ id: 1, body: "one" }], T0);
        assert.isFalse(yield* store.update(sub, "target-b", filter, true));
        assert.isTrue(yield* store.update(sub, sub.target, filter, false));
        // Disabled: nothing is due, the delivery stays pending.
        assert.deepStrictEqual(yield* store.due(T0, 10), []);
        // The stale copy can no longer write.
        assert.isFalse(yield* store.ingest(sub, "2026-12-09", [{ id: 2, body: "two" }], T0));
        assert.isFalse(yield* store.failed(sub, T0));
        assert.isFalse(yield* store.update(sub, sub.target, filter, true));
        assert.isFalse(yield* store.remove(sub));
        const [current] = yield* store.list();
        assert.strictEqual(current?.revision, 1);
        assert.strictEqual(current?.lastDay, DAY);
        assert.strictEqual(current?.pending, 1);
        assert.isFalse(current?.enabled);

        assert.isTrue(yield* store.failed(current!, T0 + 5));
        const [afterFailure] = yield* store.list();
        assert.isTrue(afterFailure?.pollFailed);
        assert.strictEqual(afterFailure?.lastPoll, T0 + 5);
        assert.strictEqual(afterFailure?.lastDay, DAY);
        assert.isTrue(yield* store.ingest(afterFailure!, "2026-12-02", [], T0 + 6));
        assert.isFalse((yield* store.list())[0]?.pollFailed);

        assert.isTrue(yield* store.update(afterFailure!, sub.target, filter, true));
        const [enabled] = yield* store.list();
        const [delivery] = yield* store.due(T0, 10);
        assert.isTrue(yield* store.finish(delivery!, true, T0));
        assert.isTrue(yield* store.update(enabled!, "target-b", filter, true));
      }),
    ),
  );

  it.effect("removes a subscription with its events", () =>
    memory((store) =>
      Effect.gen(function* () {
        const sub = yield* store.create(account, "target-a", filter, true, DAY, [1], T0);
        yield* store.ingest(sub, DAY, [{ id: 2, body: "two" }], T0);
        assert.isTrue(yield* store.remove(sub));
        assert.deepStrictEqual(yield* store.list(), []);
        assert.deepStrictEqual(yield* store.due(T0, 10), []);
        const sql = yield* SqlClient.SqlClient;
        const [row] = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM fio_webhook_events`;
        assert.strictEqual(row?.n, 0);
      }),
    ),
  );

  it.effect("rolls back the cursor when queuing fails", () =>
    memory((store) =>
      Effect.gen(function* () {
        const sub = yield* store.create(account, "target-a", filter, true, DAY, [], T0);
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          CREATE TRIGGER refuse_666 BEFORE INSERT ON fio_webhook_events WHEN NEW.movement_id = 666
          BEGIN SELECT RAISE(ABORT, 'refused'); END
        `;
        const exit = yield* Effect.exit(
          store.ingest(
            sub,
            "2026-12-05",
            [
              { id: 1, body: "one" },
              { id: 666, body: "x" },
            ],
            T0,
          ),
        );
        assert.strictEqual(exit._tag, "Failure");
        assert.deepStrictEqual(yield* store.due(T0, 10), []);
        const [current] = yield* store.list();
        assert.strictEqual(current?.lastDay, DAY);
      }),
    ),
  );
});
