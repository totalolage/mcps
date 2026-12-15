import { randomBytes } from "node:crypto";
import { Clock, Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { Account } from "../accounts.js";
import { pragueDateOf } from "../cache/dates.js";
import { makeGrantCheck } from "./grants.js";
import type { Filter } from "./model.js";

/** Failed attempts after which a delivery is dead. */
export const MAX_ATTEMPTS = 8;
const BASE_DELAY_MS = 30_000;
const MAX_DELAY_MS = 60 * 60_000;
/** Rows per multi-row INSERT, well below SQLite's bound-parameter limit. */
const CHUNK = 200;

/** Delay before the next attempt after `attempts` failures (1-based): 30 s doubling, at most an hour. */
export const backoff = (attempts: number): number => Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** Math.max(0, attempts - 1));

export interface Destination {
  readonly name: string;
  readonly sealed: string | null;
}

export interface Subscription {
  readonly owner: string;
  readonly sealed: string | null;
  readonly id: string;
  /** Account.id at creation. */
  readonly accountId: string;
  /** Account.tokenFingerprint at creation. */
  readonly fingerprint: string;
  readonly target: string;
  readonly filter: Filter;
  readonly enabled: boolean;
  /** Bumped by every update; writes from a stale copy are refused. */
  readonly revision: number;
  readonly createdAt: number;
  /** Deliveries still to be attempted. */
  readonly pending: number;
  /** Deliveries given up after MAX_ATTEMPTS failures. */
  readonly dead: number;
}

export interface Attempt {
  readonly at: number;
  readonly status: number | null;
  readonly error: string | null;
  readonly manual: boolean;
}

export interface WebhookEvent {
  readonly id: number;
  readonly target: string;
  readonly body: string;
  readonly state: "pending" | "dead" | "delivered";
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly nextAt: number | null;
  readonly attempts: readonly Attempt[];
}

export interface Delivery {
  readonly subscriptionId: string;
  /** The movement id. */
  readonly id: number;
  readonly body: string;
  /** Failed attempts so far. */
  readonly attempts: number;
}

export interface Movement {
  readonly id: number;
  /** The payload to deliver, or null when the movement does not match the filter. */
  readonly body: string | null;
}

interface SubscriptionRow {
  readonly owner: string;
  readonly sealed: string | null;
  readonly id: string;
  readonly account_id: string;
  readonly fingerprint: string;
  readonly target: string;
  readonly filter_json: string;
  readonly enabled: number;
  readonly revision: number;
  readonly created_at: number;
  readonly pending: number;
  readonly dead: number;
}

const toSubscription = (row: SubscriptionRow): Subscription => ({
  owner: row.owner,
  sealed: row.sealed,
  id: row.id,
  accountId: row.account_id,
  fingerprint: row.fingerprint,
  target: row.target,
  filter: JSON.parse(row.filter_json) as Filter,
  enabled: row.enabled === 1,
  revision: row.revision,
  createdAt: row.created_at,
  pending: row.pending,
  dead: row.dead,
});

const chunks = <A>(items: ReadonlyArray<A>): ReadonlyArray<ReadonlyArray<A>> => {
  const out: Array<ReadonlyArray<A>> = [];
  for (let i = 0; i < items.length; i += CHUNK) out.push(items.slice(i, i + CHUNK));
  return out;
};

export const WEBHOOK_MIGRATIONS = {
  "0013_transaction_webhooks": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      CREATE TABLE fio_webhook_subscriptions (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        target TEXT NOT NULL,
        filter_json TEXT NOT NULL,
        enabled INTEGER NOT NULL,
        revision INTEGER NOT NULL,
        last_day TEXT NOT NULL,
        last_poll INTEGER NOT NULL,
        poll_failures INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      )
    `;
    yield* sql`
      CREATE TABLE fio_webhook_events (
        subscription_id TEXT NOT NULL REFERENCES fio_webhook_subscriptions (id) ON DELETE CASCADE,
        movement_id INTEGER NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('baseline', 'nonmatch', 'pending', 'delivered', 'dead')),
        body TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_at INTEGER,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (subscription_id, movement_id)
      )
    `;
    yield* sql`
      CREATE INDEX fio_webhook_events_due ON fio_webhook_events (next_at) WHERE state = 'pending'
    `;

    yield* sql`CREATE INDEX fio_webhook_event_counts ON fio_webhook_events (subscription_id, state)`;
  }),
  "0014_webhook_history": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ALTER TABLE fio_webhook_subscriptions DROP COLUMN last_day`;
    yield* sql`ALTER TABLE fio_webhook_subscriptions DROP COLUMN last_poll`;
    // Earlier preview builds used either poll_failed or poll_failures.
    const columns = yield* sql<{ name: string }>`PRAGMA table_info(fio_webhook_subscriptions)`;
    for (const { name } of columns) {
      if (name === "poll_failed" || name === "poll_failures")
        yield* sql`ALTER TABLE fio_webhook_subscriptions DROP COLUMN ${sql(name)}`;
    }
    yield* sql`ALTER TABLE fio_webhook_events ADD COLUMN target TEXT`;
    yield* sql`ALTER TABLE fio_webhook_events ADD COLUMN created_at INTEGER`;
    yield* sql`ALTER TABLE fio_webhook_events ADD COLUMN manual INTEGER NOT NULL DEFAULT 0`;
    yield* sql`UPDATE fio_webhook_events SET created_at = updated_at,
      target = (SELECT target FROM fio_webhook_subscriptions WHERE id = subscription_id)`;
    yield* sql`CREATE INDEX fio_webhook_history ON fio_webhook_events(subscription_id, created_at DESC, movement_id DESC) WHERE body IS NOT NULL`;
    yield* sql`CREATE TABLE fio_webhook_attempts (
      id INTEGER PRIMARY KEY, subscription_id TEXT NOT NULL, movement_id INTEGER NOT NULL,
      at INTEGER NOT NULL, status INTEGER, error TEXT, manual INTEGER NOT NULL,
      FOREIGN KEY (subscription_id, movement_id) REFERENCES fio_webhook_events(subscription_id,movement_id) ON DELETE CASCADE
    )`;
    yield* sql`CREATE INDEX fio_webhook_attempt_event ON fio_webhook_attempts(subscription_id,movement_id,id)`;
  }),
  "0015_webhook_pauses": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE fio_webhook_pauses (
      subscription_id TEXT NOT NULL REFERENCES fio_webhook_subscriptions(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL, paused_at INTEGER NOT NULL, resumed_at INTEGER,
      PRIMARY KEY (subscription_id, revision)
    )`;
    yield* sql`INSERT INTO fio_webhook_pauses (subscription_id, revision, paused_at)
      SELECT id, revision, created_at FROM fio_webhook_subscriptions WHERE enabled = 0`;
  }),
  "0016_webhook_endpoints": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ALTER TABLE fio_webhook_subscriptions ADD COLUMN owner TEXT NOT NULL DEFAULT 'local'`;
    yield* sql`ALTER TABLE fio_webhook_subscriptions ADD COLUMN sealed TEXT`;
    // Earlier preview subscriptions have no attributable grant. Require explicit admin resumption.
    yield* sql`UPDATE fio_webhook_subscriptions SET enabled = 0, revision = revision + 1 WHERE enabled = 1`;
    yield* sql`INSERT INTO fio_webhook_pauses (subscription_id, revision, paused_at)
      SELECT id, revision, created_at FROM fio_webhook_subscriptions s WHERE NOT EXISTS
      (SELECT 1 FROM fio_webhook_pauses p WHERE p.subscription_id=s.id AND resumed_at IS NULL)`;
  }),
};

/**
 * Webhook subscriptions, their seen movements and delivery queue on `sql`.
 * Meant for one process: the worker that calls
 * `due` and `finish` is assumed to be the only one.
 *
 * Every movement a subscription has seen keeps a row in
 * fio_webhook_events: `baseline` (present when created), `nonmatch`,
 * `pending`, `delivered` or `dead`. The primary key is the dedupe.
 */
export const makeWebhookStore = Effect.fn("WebhookStore.make")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const checkGrant = yield* makeGrantCheck();
  const authorized = (sub: Subscription) =>
    sub.owner === "local" ? Effect.succeed(true) : checkGrant(sub.owner, sub.fingerprint);
  const list = Effect.fn("WebhookStore.list")(function* () {
    const rows = yield* sql<SubscriptionRow>`
      SELECT s.id, s.owner, s.sealed, s.account_id, s.fingerprint, s.target, s.filter_json, s.enabled, s.revision,
             s.created_at,
             (SELECT COUNT(*) FROM fio_webhook_events e WHERE e.subscription_id = s.id AND e.state = 'pending') AS pending,
             (SELECT COUNT(*) FROM fio_webhook_events e WHERE e.subscription_id = s.id AND e.state = 'dead') AS dead
      FROM fio_webhook_subscriptions s
      ORDER BY s.created_at, s.id
    `;
    return rows.map(toSubscription);
  });

  // Keep the baseline even when a refresh removes a movement and later restores it.
  const baseline = (id: string, fingerprint: string, createdAt: number) => sql`
    INSERT INTO fio_webhook_events (subscription_id, movement_id, state, created_at, updated_at)
    SELECT ${id}, t.movement_id, 'baseline', ${createdAt}, ${createdAt}
    FROM transactions t JOIN bindings b ON b.account_key = t.account_key
    WHERE b.token_fingerprint = ${fingerprint} AND t.date >= ${pragueDateOf(createdAt)}
    ON CONFLICT(subscription_id, movement_id) DO NOTHING
  `;

  const create = Effect.fn("WebhookStore.create")(function* (
    account: Account,
    target: string,
    filter: Filter,
    enabled: boolean,
    now: number,
    owner = "local",
    sealed: string | null = null,
  ) {
    const id = `whk_${randomBytes(12).toString("hex")}`;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`INSERT INTO fio_webhook_subscriptions ${sql.insert({
          id,
          owner,
          sealed,
          account_id: account.id,
          fingerprint: account.tokenFingerprint,
          target,
          filter_json: JSON.stringify(filter),
          enabled: enabled ? 1 : 0,
          revision: 0,
          created_at: now,
        })}`;
        if (!enabled)
          yield* sql`INSERT INTO fio_webhook_pauses (subscription_id, revision, paused_at) VALUES (${id}, 0, ${now})`;
        yield* baseline(id, account.tokenFingerprint, now);
      }),
    );
    return {
      id,
      owner,
      sealed,
      accountId: account.id,
      fingerprint: account.tokenFingerprint,
      target,
      filter,
      enabled,
      revision: 0,
      createdAt: now,
      pending: 0,
      dead: 0,
    } satisfies Subscription;
  });

  /**
   * Changes target, filter and enabled when `sub` is still current; bumps the
   * revision. Pending deliveries stay queued, so the target cannot change
   * while any is pending. Returns false when refused.
   */
  const update = Effect.fn("WebhookStore.update")(function* (
    sub: Subscription,
    target: string,
    filter: Filter,
    enabled: boolean,
    sealed: string | null = sub.sealed,
  ) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const rows = yield* sql<{ id: string }>`
      UPDATE fio_webhook_subscriptions
      SET target = ${target}, sealed = ${sealed}, filter_json = ${JSON.stringify(filter)}, enabled = ${enabled ? 1 : 0},
          revision = revision + 1
      WHERE id = ${sub.id} AND revision = ${sub.revision}
        AND (target = ${target} OR NOT EXISTS (
          SELECT 1 FROM fio_webhook_events e WHERE e.subscription_id = ${sub.id} AND e.state = 'pending'
        ))
      RETURNING id
    `;
        if (!rows.length) return false;
        if (enabled !== sub.enabled) {
          const now = yield* Clock.currentTimeMillis;
          if (enabled) {
            yield* sql`UPDATE fio_webhook_pauses SET resumed_at = ${now}
              WHERE subscription_id = ${sub.id} AND resumed_at IS NULL`;
            yield* baseline(sub.id, sub.fingerprint, sub.createdAt);
          } else {
            yield* sql`INSERT INTO fio_webhook_pauses (subscription_id, revision, paused_at)
              VALUES (${sub.id}, ${sub.revision + 1}, ${now})`;
          }
        }
        return true;
      }),
    );
  });

  /** Deletes the subscription and all its events when `sub` is still current. */
  const remove = Effect.fn("WebhookStore.remove")(function* (sub: Subscription) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const rows = yield* sql<{ id: string }>`
          DELETE FROM fio_webhook_subscriptions WHERE id = ${sub.id} AND revision = ${sub.revision} RETURNING id
        `;
        if (rows.length === 0) return false;
        // Explicit, as foreign keys may be off on this connection.
        yield* sql`DELETE FROM fio_webhook_pauses WHERE subscription_id = ${sub.id}`;
        yield* sql`DELETE FROM fio_webhook_attempts WHERE subscription_id = ${sub.id}`;
        yield* sql`DELETE FROM fio_webhook_events WHERE subscription_id = ${sub.id}`;
        return true;
      }),
    );
  });

  // The cache calls this inside its write transaction, before advancing sync state.
  const ingest = Effect.fn("WebhookStore.ingest")(function* (
    sub: Subscription,
    movements: readonly Movement[],
    now: number,
  ) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const current =
          yield* sql`SELECT 1 FROM fio_webhook_subscriptions WHERE id=${sub.id} AND revision=${sub.revision} AND enabled=1`;
        if (!current.length) return false;
        for (const part of chunks(movements)) {
          yield* sql`INSERT INTO fio_webhook_events ${sql.insert(
            part.map(({ id, body }) => ({
              subscription_id: sub.id,
              movement_id: id,
              target: sub.target,
              state: body === null ? "nonmatch" : "pending",
              body,
              attempts: 0,
              next_at: body === null ? null : now,
              created_at: now,
              updated_at: now,
            })),
          )} ON CONFLICT(subscription_id,movement_id) DO NOTHING`;
        }
        return true;
      }),
    );
  });

  /** Pending deliveries of enabled subscriptions whose next attempt is due, oldest first. */
  const due = Effect.fn("WebhookStore.due")(function* (now: number, limit: number, active?: readonly string[]) {
    if (active?.length === 0) return [];
    const scope = active === undefined ? sql`` : sql`AND e.subscription_id IN ${sql.in(active)}`;
    const rows = yield* sql<{ subscription_id: string; movement_id: number; body: string; attempts: number }>`
      SELECT e.subscription_id, e.movement_id, e.body, e.attempts
      FROM fio_webhook_events e
      JOIN fio_webhook_subscriptions s ON s.id = e.subscription_id
      WHERE e.state = 'pending' AND e.next_at <= ${now} AND s.enabled = 1 ${scope}
      ORDER BY e.next_at, e.subscription_id, e.movement_id
      LIMIT ${Math.max(0, Math.floor(limit))}
    `;
    return rows.map(
      (row): Delivery => ({
        subscriptionId: row.subscription_id,
        id: row.movement_id,
        body: row.body,
        attempts: row.attempts,
      }),
    );
  });

  // A redelivery starts a fresh retry budget and keeps the original event, key and history.
  const redeliver = Effect.fn("WebhookStore.redeliver")(function* (sub: Subscription, id: number, now: number) {
    const rows =
      yield* sql`UPDATE fio_webhook_events SET state='pending', attempts=0, next_at=${now},updated_at=${now},manual=1
      WHERE subscription_id=${sub.id} AND movement_id=${id} AND state IN ('dead','delivered') AND body IS NOT NULL
      AND target=${sub.target} AND EXISTS (SELECT 1 FROM fio_webhook_subscriptions WHERE id=${sub.id} AND enabled=1
        AND revision=${sub.revision} AND target=${sub.target}) RETURNING movement_id`;
    return rows.length > 0;
  });

  const finish = Effect.fn("WebhookStore.finish")(function* (
    delivery: Delivery,
    result: { readonly ok: boolean; readonly status: number | null; readonly error: string | null },
    now: number,
  ) {
    const attempts = delivery.attempts + 1;
    let state = "pending";
    if (result.ok) state = "delivered";
    else if (attempts >= MAX_ATTEMPTS) state = "dead";
    const nextAt = state === "pending" ? now + backoff(attempts) : null;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const [row] = yield* sql<{ manual: number }>`
        UPDATE fio_webhook_events SET state=${state}, next_at=${nextAt}, attempts=${attempts}, updated_at=${now}
        WHERE subscription_id=${delivery.subscriptionId} AND movement_id=${delivery.id}
          AND state='pending' AND attempts=${delivery.attempts} RETURNING manual`;
        if (!row) return false;
        yield* sql`INSERT INTO fio_webhook_attempts ${sql.insert({
          subscription_id: delivery.subscriptionId,
          movement_id: delivery.id,
          at: now,
          status: result.status,
          error: result.error,
          manual: row.manual && attempts === 1 ? 1 : 0,
        })}`;
        return true;
      }),
    );
  });

  const history = Effect.fn("WebhookStore.history")(function* (sub: Subscription, limit: number, offset: number) {
    const rows = yield* sql<{
      movement_id: number;
      body: string;
      target: string;
      state: WebhookEvent["state"];
      created_at: number;
      updated_at: number;
      next_at: number | null;
      history: string;
    }>`
      SELECT e.*, (SELECT json_group_array(json_object('at',a.at,'status',a.status,'error',a.error,'manual',json(iif(a.manual,'true','false'))) ORDER BY a.id)
       FROM fio_webhook_attempts a WHERE a.subscription_id=e.subscription_id AND a.movement_id=e.movement_id) AS history
      FROM fio_webhook_events e WHERE e.subscription_id=${sub.id} AND e.body IS NOT NULL
      ORDER BY e.created_at DESC, e.movement_id DESC LIMIT ${limit} OFFSET ${offset}`;
    return rows.map(
      (row): WebhookEvent => ({
        id: row.movement_id,
        body: row.body,
        target: row.target,
        state: row.state,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        nextAt: row.next_at,
        attempts: JSON.parse(row.history) as Attempt[],
      }),
    );
  });

  const seenIds = Effect.fn("WebhookStore.seenIds")(function* (sub: Subscription, ids: readonly number[]) {
    const rows = yield* sql<{ movement_id: number }>`
      SELECT movement_id FROM fio_webhook_events WHERE subscription_id = ${sub.id}
        AND movement_id IN (SELECT value FROM json_each(${JSON.stringify(ids)}))
    `;
    return new Set(rows.map((r) => r.movement_id));
  });

  // Until a token is verified we cannot associate its rule with a bank account at resume.
  const pauses = (sub: Subscription) => sql<{ paused_at: number; resumed_at: number }>`
    SELECT paused_at, resumed_at FROM fio_webhook_pauses
    WHERE subscription_id = ${sub.id} AND resumed_at IS NOT NULL
  `;

  return { authorized, pauses, seenIds, list, create, update, remove, ingest, due, finish, history, redeliver };
});

export type WebhookStore = Effect.Success<ReturnType<typeof makeWebhookStore>>;
