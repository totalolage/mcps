import { Clock, Effect, Result, Schedule } from "effect";
import type { Account, AccountsShape } from "../accounts.js";
import { pragueDateOf } from "../cache/dates.js";
import { type CacheSealing, openValue, sealValue } from "../cache/encryption.js";
import type { CommitContext, CommitInput } from "../cache/store.js";
import type { Transaction } from "../statement.js";
import { resolveTarget, targetFor } from "./destinations.js";
import { matches, payload, statementBalances, testPayload } from "./model.js";
import type { Subscription, WebhookStore } from "./store.js";
import type { Target } from "./targets.js";

export const belongsTo = (sub: Subscription, account: Account) =>
  sub.accountId === account.id && sub.fingerprint === account.tokenFingerprint;

export function openBody(subId: string, id: number, body: string, sealing: CacheSealing) {
  return body.startsWith("v1.")
    ? Result.getOrNull(openValue(sealing.dataKey, "webhook_deliveries", "body", subId, id, body))
    : body;
}

export const sendTest = Effect.fn("Webhooks.test")(function* (
  sub: Subscription,
  account: Account,
  target: Target,
  store: WebhookStore,
) {
  if (!belongsTo(sub, account) || !targetFor([target], account, sub.target)) return false;
  if (!(yield* store.list()).some((s) => s.id === sub.id && s.revision === sub.revision)) return false;
  if (!(yield* store.authorized(sub))) return false;
  return yield* target.send(testPayload(sub.id, account.name));
});

export function makeWorker(store: WebhookStore, targets: readonly Target[], accounts: AccountsShape, sealing: CacheSealing) {
  // Runs on the same connection and transaction as the cache upsert. No network I/O here.
  const onCommit = Effect.fn("Webhooks.onCommit")(function* (input: CommitInput, context: CommitContext) {
    const current = yield* accounts.list;
    const subs = (yield* store.list()).filter((s) => s.enabled && context.fingerprints.has(s.fingerprint));
    if (!subs.length) return;
    const rows = input.statement.transactions.filter(
      (tx): tx is Transaction & { id: number; date: string } =>
        tx.date !== null && tx.id !== null && Number.isSafeInteger(tx.id) && tx.id > 0,
    );
    const balances = statementBalances(input.statement);
    const now = yield* Clock.currentTimeMillis;
    for (const sub of subs) {
      const account = current.find((a) => belongsTo(sub, a));
      if (!account || !(yield* store.authorized(sub))) continue;
      const start = pragueDateOf(sub.createdAt);
      // A token may only become bound after another token cached the movement.
      // Consider those arrivals when this token confirms them, without replaying older cache rows.
      const pauses = yield* store.pauses(sub);
      const candidates = rows.filter((tx) => {
        const firstSeen = context.firstSeen.get(tx.id);
        if (tx.date < start) return false;
        if (firstSeen === undefined) return true;
        return firstSeen >= sub.createdAt && !pauses.some((p) => firstSeen >= p.paused_at && firstSeen <= p.resumed_at);
      });
      if (!candidates.length) continue;
      const seen = yield* store.seenIds(
        sub,
        candidates.map((tx) => tx.id),
      );
      const movements = yield* Effect.forEach(
        candidates.filter((tx) => !seen.has(tx.id)),
        Effect.fnUntraced(function* (tx) {
          const body = matches(sub.filter, tx) ? payload(sub.id, account.name, balances, tx) : null;
          const encoded =
            sealing.encrypt && sealing.dataKey
              ? yield* sealValue(sealing.dataKey, "webhook_deliveries", "body", sub.id, tx.id, body)
              : body;
          return { id: tx.id, body: encoded };
        }),
      );
      if (movements.length) yield* store.ingest(sub, movements, now);
    }
  });

  // One serial queue per destination. Limit concurrent work across client endpoints.
  const deliver = Effect.fnUntraced(function* (ids: readonly string[], destination?: Target) {
    for (const item of yield* store.due(yield* Clock.currentTimeMillis, 32, ids)) {
      const sub = (yield* store.list()).find((s) => s.id === item.subscriptionId && s.enabled);
      if (!sub || !(yield* store.authorized(sub))) continue;
      if (destination ? sub.sealed !== null || sub.target !== destination.name : sub.sealed === null) continue;
      const account = (yield* accounts.list).find((a) => belongsTo(sub, a));
      const target = account && resolveTarget(sub, account, targets, sealing.dataKey);
      if (!target) continue;
      const body = openBody(sub.id, item.id, item.body, sealing);
      const result = body ? yield* target.sendDetailed(body) : { ok: false, status: null, error: "payload_unavailable" };
      yield* store.finish(item, result, yield* Clock.currentTimeMillis);
      // A stalled client endpoint must not spend an entire batch timing out while others wait.
      if (!destination && !result.ok) break;
    }
  });
  const dispatchers = targets.map(
    Effect.fnUntraced(function* (destination: Target) {
      const current = yield* accounts.list;
      const candidates = (yield* store.list())
        .filter(
          (sub) =>
            sub.pending > 0 && sub.sealed === null &&
            sub.target === destination.name &&
            sub.enabled &&
            current.some((account) => belongsTo(sub, account) && targetFor(targets, account, sub.target)),
        );
      const active = yield* Effect.filter(candidates, store.authorized);
      yield* deliver(active.map((sub) => sub.id), destination);
    }),
  );
  if (sealing.dataKey)
    dispatchers.push(
      Effect.gen(function* () {
        const active = (yield* store.list()).filter((sub) => sub.pending > 0 && sub.sealed !== null && sub.enabled);
        yield* Effect.forEach(active, (sub) => deliver([sub.id]), { concurrency: 8, discard: true });
      }),
    );
  return { onCommit, dispatchers };
}

export const runWorker = Effect.fn("Webhooks.start")(function* ({ dispatchers }: ReturnType<typeof makeWorker>) {
  for (const deliver of dispatchers)
    yield* Effect.forkScoped(
      deliver.pipe(
        Effect.catchCause(() => Effect.logError("FIO webhook delivery worker failed. Retrying.")),
        Effect.repeat(Schedule.spaced("2 seconds")),
      ),
    );
});
