import { randomBytes } from "node:crypto";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { Account } from "../accounts.js";
import type { Filter } from "./model.js";

/** Failed attempts after which a delivery is dead. */
export const MAX_ATTEMPTS = 8;
const BASE_DELAY_MS = 30_000;
const MAX_DELAY_MS = 60 * 60_000;
/** Rows per multi-row INSERT, well below SQLite's bound-parameter limit. */
const CHUNK = 200;

/** Delay before the next attempt after `attempts` failures (1-based): 30 s doubling, at most an hour. */
export const backoff = (attempts: number): number => Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** Math.max(0, attempts - 1));

export interface Subscription {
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
  /** The last Prague day (YYYY-MM-DD) ingested. */
  readonly lastDay: string;
  /** Epoch ms of the last poll, successful or not. */
  readonly lastPoll: number;
  /** The last poll failed (lastDay was not advanced). */
  readonly pollFailed: boolean;
  readonly pollFailures: number;
  /** Deliveries still to be attempted. */
  readonly pending: number;
  /** Deliveries given up after MAX_ATTEMPTS failures. */
  readonly dead: number;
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
  readonly id: string;
  readonly account_id: string;
  readonly fingerprint: string;
  readonly target: string;
  readonly filter_json: string;
  readonly enabled: number;
  readonly revision: number;
  readonly last_day: string;
  readonly last_poll: number;
  readonly poll_failures: number;
  readonly pending: number;
  readonly dead: number;
}

const toSubscription = (row: SubscriptionRow): Subscription => ({
  id: row.id,
  accountId: row.account_id,
  fingerprint: row.fingerprint,
  target: row.target,
  filter: JSON.parse(row.filter_json) as Filter,
  enabled: row.enabled === 1,
  revision: row.revision,
  lastDay: row.last_day,
  lastPoll: row.last_poll,
  pollFailed: row.poll_failures > 0,
  pollFailures: row.poll_failures,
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
  // Avoid rebuilding or sealing payloads for the entire overlap on every poll.
  // The primary key remains authoritative when ingest commits the new rows.
  const unseen = Effect.fn("WebhookStore.unseen")(function* (sub: Subscription, ids: readonly number[]) {
    const remaining = new Set(ids);
    for (const part of chunks(ids)) {
      const rows = yield* sql<{ movement_id: number }>`
        SELECT movement_id FROM fio_webhook_events
        WHERE subscription_id = ${sub.id} AND movement_id IN ${sql.in(part)}
      `;
      for (const row of rows) remaining.delete(row.movement_id);
    }
    return remaining;
  });

  const list = Effect.fn("WebhookStore.list")(function* () {
    const rows = yield* sql<SubscriptionRow>`
      SELECT s.id, s.account_id, s.fingerprint, s.target, s.filter_json, s.enabled, s.revision,
             s.last_day, s.last_poll, s.poll_failures,
             (SELECT COUNT(*) FROM fio_webhook_events e WHERE e.subscription_id = s.id AND e.state = 'pending') AS pending,
             (SELECT COUNT(*) FROM fio_webhook_events e WHERE e.subscription_id = s.id AND e.state = 'dead') AS dead
      FROM fio_webhook_subscriptions s
      ORDER BY s.created_at, s.id
    `;
    return rows.map(toSubscription);
  });

  /** Creates a subscription whose cursor is `day` and that has already seen `seen`. */
  const create = Effect.fn("WebhookStore.create")(function* (
    account: Account,
    target: string,
    filter: Filter,
    enabled: boolean,
    day: string,
    seen: ReadonlyArray<number>,
    now: number,
  ) {
    const id = `whk_${randomBytes(12).toString("hex")}`;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`INSERT INTO fio_webhook_subscriptions ${sql.insert({
          id,
          account_id: account.id,
          fingerprint: account.tokenFingerprint,
          target,
          filter_json: JSON.stringify(filter),
          enabled: enabled ? 1 : 0,
          revision: 0,
          last_day: day,
          last_poll: now,
          poll_failures: 0,
          created_at: now,
        })}`;
        for (const part of chunks([...new Set(seen)])) {
          yield* sql`INSERT OR IGNORE INTO fio_webhook_events ${sql.insert(
            part.map((movement) => ({
              subscription_id: id,
              movement_id: movement,
              state: "baseline",
              body: null,
              attempts: 0,
              next_at: null,
              updated_at: now,
            })),
          )}`;
        }
      }),
    );
    const subscription: Subscription = {
      id,
      accountId: account.id,
      fingerprint: account.tokenFingerprint,
      target,
      filter,
      enabled,
      revision: 0,
      lastDay: day,
      lastPoll: now,
      pollFailed: false,
      pollFailures: 0,
      pending: 0,
      dead: 0,
    };
    return subscription;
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
  ) {
    const rows = yield* sql<{ id: string }>`
      UPDATE fio_webhook_subscriptions
      SET target = ${target}, filter_json = ${JSON.stringify(filter)}, enabled = ${enabled ? 1 : 0},
          revision = revision + 1
      WHERE id = ${sub.id} AND revision = ${sub.revision}
        AND (target = ${target} OR NOT EXISTS (
          SELECT 1 FROM fio_webhook_events e WHERE e.subscription_id = ${sub.id} AND e.state = 'pending'
        ))
      RETURNING id
    `;
    return rows.length > 0;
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
        yield* sql`DELETE FROM fio_webhook_events WHERE subscription_id = ${sub.id}`;
        return true;
      }),
    );
  });

  /**
   * Records a successful poll of `day` in one transaction: movements not seen
   * before are queued (body) or marked as non-matching (null), and the cursor
   * moves to `day`. Nothing is written when `sub` is stale; returns false then.
   */
  const ingest = Effect.fn("WebhookStore.ingest")(function* (
    sub: Subscription,
    day: string,
    movements: ReadonlyArray<Movement>,
    now: number,
  ) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const rows = yield* sql<{ id: string }>`
          UPDATE fio_webhook_subscriptions
          SET last_day = ${day}, last_poll = ${now}, poll_failures = 0
          WHERE id = ${sub.id} AND revision = ${sub.revision}
          RETURNING id
        `;
        if (rows.length === 0) return false;
        const unique = new Map<number, string | null>();
        for (const movement of movements) if (!unique.has(movement.id)) unique.set(movement.id, movement.body);
        for (const part of chunks([...unique])) {
          yield* sql`INSERT OR IGNORE INTO fio_webhook_events ${sql.insert(
            part.map(([movement, body]) => ({
              subscription_id: sub.id,
              movement_id: movement,
              state: body === null ? "nonmatch" : "pending",
              body,
              attempts: 0,
              next_at: body === null ? null : now,
              updated_at: now,
            })),
          )}`;
        }
        return true;
      }),
    );
  });

  /** Records a failed poll without moving the cursor. False when `sub` is stale. */
  const failed = Effect.fn("WebhookStore.failed")(function* (sub: Subscription, now: number) {
    const rows = yield* sql<{ id: string }>`
      UPDATE fio_webhook_subscriptions SET last_poll = ${now}, poll_failures = poll_failures + 1
      WHERE id = ${sub.id} AND revision = ${sub.revision}
      RETURNING id
    `;
    return rows.length > 0;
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

  /**
   * Records an attempt: delivered on success (the body is dropped), else
   * retried with exponential backoff until MAX_ATTEMPTS failures, then dead.
   * False when the delivery was no longer pending at `delivery.attempts`.
   */
  const finish = Effect.fn("WebhookStore.finish")(function* (delivery: Delivery, success: boolean, now: number) {
    const attempts = delivery.attempts + 1;
    let state = "pending";
    if (success) state = "delivered";
    else if (attempts >= MAX_ATTEMPTS) state = "dead";
    const nextAt = state === "pending" ? now + backoff(attempts) : null;
    const rows = yield* sql<{ movement_id: number }>`
      UPDATE fio_webhook_events
      SET state = ${state}, body = CASE WHEN ${state} = 'delivered' THEN NULL ELSE body END,
          next_at = ${nextAt}, attempts = ${attempts}, updated_at = ${now}
      WHERE subscription_id = ${delivery.subscriptionId} AND movement_id = ${delivery.id}
        AND state = 'pending' AND attempts = ${delivery.attempts}
      RETURNING movement_id
    `;
    return rows.length > 0;
  });

  return { list, create, update, remove, ingest, failed, due, finish, unseen };
});

export type WebhookStore = Effect.Success<ReturnType<typeof makeWebhookStore>>;
