import { Clock, Effect, Result, Schedule } from "effect";
import type { Account, AccountsShape } from "../accounts.js";
import { addDays, pragueToday } from "../cache/dates.js";
import { type CacheSealing, openValue, sealValue } from "../cache/encryption.js";
import { InvalidInput } from "../errors.js";
import type { FioApiShape } from "../fio-api.js";
import type { NormalizedStatement, Transaction } from "../statement.js";
import { matches, payload, statementBalances } from "./model.js";
import type { Subscription, WebhookStore } from "./store.js";
import type { Target } from "./targets.js";

export const belongsTo = (sub: Subscription, account: Account) =>
  sub.accountId === account.id && sub.fingerprint === account.tokenFingerprint;

export const targetFor = (targets: readonly Target[], account: Account, name: string) =>
  targets.find((target) => target.name === name && target.accounts.includes(account.name));

// One snapshot at creation prevents replaying the account's history. On restart
// extend the same overlap back to the last committed day, even across downtime.
const windowStart = (day: string) => addDays(day, -6);

function identified(
  statement: NormalizedStatement,
): statement is Omit<NormalizedStatement, "transactions"> & { transactions: Array<Transaction & { id: number }> } {
  if (statement.transactionCount !== statement.transactions.length) return false;
  const seen = new Set<number>();
  for (const { id } of statement.transactions) {
    if (id === null || !Number.isSafeInteger(id) || id <= 0 || seen.has(id)) return false;
    seen.add(id);
  }
  return true;
}

export const baseline = Effect.fn("Webhooks.baseline")(function* (fio: FioApiShape, account: Account) {
  const day = yield* pragueToday;
  const statement = yield* fio.periods(account, windowStart(day), day);
  if (!identified(statement))
    return yield* new InvalidInput({ detail: "FIO returned movements without usable IDs. Retry creation later." });
  return { day, ids: statement.transactions.map((tx) => tx.id) };
});

export function makeWorker(
  store: WebhookStore,
  targets: readonly Target[],
  accounts: AccountsShape,
  fio: FioApiShape,
  sealing: CacheSealing,
  pollSeconds = 120,
) {
  const pollGroup = Effect.fn("Webhooks.pollGroup")(function* (group: Array<{ sub: Subscription; account: Account }>) {
    const first = group[0];
    if (!first) return;
    const today = yield* pragueToday;
    const end = addDays(first.sub.lastDay, 23);
    const day = end < today ? end : today;
    const result = yield* fio.periods(first.account, windowStart(first.sub.lastDay), day, "background").pipe(Effect.result);
    const now = yield* Clock.currentTimeMillis;
    if (Result.isFailure(result) || !identified(result.success)) {
      for (const { sub } of group) yield* store.failed(sub, now);
      return;
    }
    const statement = result.success;
    const balances = statementBalances(statement);
    for (const { sub, account } of group) {
      const unseen = yield* store.unseen(
        sub,
        statement.transactions.map((tx) => tx.id),
      );
      const movements = yield* Effect.forEach(
        statement.transactions.filter((tx) => unseen.has(tx.id)),
        (tx) => {
          const body = matches(sub.filter, tx) ? payload(sub.id, account.name, balances, tx) : null;
          const encoded =
            sealing.encrypt && sealing.dataKey
              ? sealValue(sealing.dataKey, "webhook_deliveries", "body", sub.id, tx.id, body)
              : Effect.succeed(body);
          return Effect.map(encoded, (value) => ({ id: tx.id, body: value }));
        },
      );
      yield* store.ingest(sub, day, movements, now);
    }
  });

  const poll = Effect.gen(function* () {
    const current = yield* accounts.list;
    const now = yield* Clock.currentTimeMillis;
    const groups = new Map<string, Array<{ sub: Subscription; account: Account }>>();
    for (const sub of yield* store.list()) {
      if (!sub.enabled) continue;
      // Persist failed-poll backoff across restarts. One successful snapshot resets it.
      const delay = pollSeconds * 1000 * 2 ** Math.min(sub.pollFailures, 5);
      if (sub.pollFailed && now - sub.lastPoll < delay) continue;
      const account = current.find((a) => belongsTo(sub, a));
      if (!account || !targetFor(targets, account, sub.target)) continue;
      const key = `${sub.fingerprint}:${sub.lastDay}`;
      const group = groups.get(key) ?? [];
      group.push({ sub, account });
      groups.set(key, group);
    }
    yield* Effect.forEach(groups.values(), pollGroup, { concurrency: "unbounded", discard: true });
  });

  // Independent dispatchers prevent a slow destination blocking the others. Resolve each destination again just
  // before POST so queued work cannot outlive a removed account or paused rule.
  const dispatchers = targets.map(
    Effect.fnUntraced(function* (destination: Target) {
      const current = yield* accounts.list;
      const active = (yield* store.list())
        .filter(
          (sub) =>
            sub.target === destination.name &&
            sub.enabled &&
            current.some((account) => belongsTo(sub, account) && targetFor(targets, account, sub.target)),
        )
        .map((sub) => sub.id);
      for (const item of yield* store.due(yield* Clock.currentTimeMillis, 32, active)) {
        const sub = (yield* store.list()).find((s) => s.id === item.subscriptionId && s.enabled);
        if (!sub) continue;
        const account = (yield* accounts.list).find((a) => belongsTo(sub, a));
        const target = account && targetFor(targets, account, sub.target);
        if (target !== destination) continue;
        const body = item.body.startsWith("v1.")
          ? Result.getOrNull(openValue(sealing.dataKey, "webhook_deliveries", "body", sub.id, item.id, item.body))
          : item.body;
        const success = body ? yield* target.send(body) : false;
        yield* store.finish(item, success, yield* Clock.currentTimeMillis);
      }
    }),
  );
  return { poll, pollSeconds, dispatchers };
}

export const runWorker = Effect.fn("Webhooks.start")(function* ({
  poll,
  pollSeconds,
  dispatchers,
}: ReturnType<typeof makeWorker>) {
  const repeat = (task: typeof poll, seconds: number) =>
    Effect.forkScoped(
      task.pipe(
        Effect.catchCause(() => Effect.logError("FIO webhook worker failed. Retrying.")),
        Effect.repeat(Schedule.spaced(`${seconds} seconds`)),
      ),
    );
  yield* repeat(poll, pollSeconds);
  for (const deliver of dispatchers) yield* repeat(deliver, 2);
});
