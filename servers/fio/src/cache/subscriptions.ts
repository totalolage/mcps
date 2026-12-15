import { Cache, Clock, Deferred, Effect, Exit, Fiber, Queue } from "effect";
import type { Account, AccountsShape } from "../accounts.js";
import type { FioRequestError } from "../errors.js";
import type { FioApiShape } from "../fio-api.js";
import type { NormalizedStatement, Transaction } from "../statement.js";
import { addDays, type DayRange, pragueDateOf } from "./dates.js";
import type { CacheStore, CommitInput } from "./store.js";

interface Token {
  readonly listeners: Set<Queue.Queue<void>>;
  webhook: boolean;
  retired: boolean;
  refreshed: Deferred.Deferred<readonly Transaction[]>;
  next: number;
  failures: number;
  rows?: readonly Transaction[];
  timer?: Fiber.Fiber<void> | undefined;
}

export const demandCheckInterval = "2 seconds";
export const pollIntervalMs = (rateLimitIntervalMs: number) => 2 * rateLimitIntervalMs;

const active = (token: Token) => !token.retired && (token.webhook || token.listeners.size > 0);
const unavailable = "Could not read new Fio payment movements.";

/** Same-priority reads share their place in the limiter. Across priorities each
 * caller queues with its own deadline, but a successful response from the
 * other queue releases the redundant waiter before it uses another slot. */
export function sharedPeriods(fio: FioApiShape): Pick<FioApiShape, "periods"> {
  type Result = Exit.Exit<NormalizedStatement, FioRequestError>;
  interface Flight {
    readonly success: Deferred.Deferred<NormalizedStatement>;
    interactive?: Deferred.Deferred<Result>;
    background?: Deferred.Deferred<Result>;
  }
  const inFlight = new Map<string, Flight>();
  const periods: FioApiShape["periods"] = (account, from, to, priority) =>
    Effect.suspend(() => {
      const key = JSON.stringify([account.tokenFingerprint, from, to]);
      const queue = priority ?? "interactive";
      const flight: Flight = inFlight.get(key) ?? { success: Deferred.makeUnsafe() };
      const pending = flight[queue];
      if (pending)
        return Deferred.await(pending).pipe(
          Effect.flatMap((result) => (Exit.hasInterrupts(result) ? periods(account, from, to, priority) : result)),
        );
      const done = Deferred.makeUnsafe<Result>();
      flight[queue] = done;
      inFlight.set(key, flight);
      const request = Effect.suspend(() => fio.periods(account, from, to, priority));
      return Effect.raceFirst(request, Deferred.await(flight.success)).pipe(
        Effect.onExit((result) =>
          Effect.sync(() => {
            delete flight[queue];
            if (!flight.interactive && !flight.background) inFlight.delete(key);
            if (Exit.isSuccess(result)) Deferred.doneUnsafe(flight.success, Effect.succeed(result.value));
            Deferred.doneUnsafe(done, Effect.succeed(result));
          }),
        ),
      );
    });
  return { periods };
}

/** One schedule per token across all grants, accounts, transports and filters.
 * Listeners consume the latest snapshot. Their queues only carry wakeups. */
export const makeSubscriptionSync = Effect.fn("SubscriptionSync.make")(function* (
  accounts: AccountsShape,
  fio: Pick<FioApiShape, "periods">,
  rateLimitIntervalMs: number,
  store?: CacheStore,
  ready: (account: Account, webhookOnly: boolean) => Effect.Effect<boolean> = () => Effect.succeed(true),
) {
  const scope = yield* Effect.scope;
  const interval = pollIntervalMs(rateLimitIntervalMs);
  const tokens = new Map<string, Token>();
  const state = (key: string) => {
    let token = tokens.get(key);
    if (!token) {
      token = {
        listeners: new Set(),
        refreshed: Deferred.makeUnsafe(),
        webhook: false,
        retired: false,
        next: 0,
        failures: 0,
      };
      tokens.set(key, token);
    }
    return token;
  };
  const publish = (token: Token, rows: readonly Transaction[], now: number) => {
    token.rows = rows;
    token.failures = 0;
    token.next = now + interval;
    for (const listener of token.listeners) Queue.offerUnsafe(listener, undefined);
  };

  // Include only committed, complete periods. A historical statement or partial
  // /last download cannot prove that the current window is up to date.
  const observed = (input: CommitInput, coverage: DayRange | undefined) => {
    const now = input.fetchedAt;
    const today = pragueDateOf(now);
    if (!coverage || coverage.to < today || coverage.from > today) return;
    const token = state(input.tokenFingerprint);
    const start = addDays(today, -6);
    const rows = input.statement.transactions.filter((t) => t.date && t.date >= start && t.date <= today);
    if (coverage.from <= start) publish(token, rows, now);
    else if (token.rows) {
      const earlier = token.rows.filter((t) => t.date && t.date >= start && t.date < coverage.from);
      publish(token, [...earlier, ...rows], now);
    }
    if (token.rows) {
      // Cancel a queued background read if another request just covered it.
      Deferred.doneUnsafe(token.refreshed, Effect.succeed(token.rows));
      token.refreshed = Deferred.makeUnsafe();
    }
  };

  // Zero retention: only requests in flight are joined here. The deadline
  // below governs both scheduled work and resource reads.
  const pending = yield* Cache.makeWith(
    Effect.fnUntraced(function* (key: string) {
      yield* Effect.yieldNow;
      const account = (yield* accounts.list).find((a) => a.tokenFingerprint === key);
      if (!account) return yield* Effect.fail(unavailable);
      const token = state(key);
      const now = yield* Clock.currentTimeMillis;
      if (token.retired) return yield* Effect.fail(unavailable);
      if (now < token.next) return token.rows ?? (yield* Effect.fail(unavailable));
      const to = pragueDateOf(now);
      const from = addDays(to, -6);
      const fetch = Effect.gen(function* () {
        const statement = yield* fio.periods(account, from, to, "background").pipe(Effect.mapError(() => unavailable));
        const fetchedAt = yield* Clock.currentTimeMillis;
        if (store) {
          yield* store
            .commit({ accountName: account.name, tokenFingerprint: key, statement, coverage: { from, to }, fetchedAt })
            .pipe(Effect.mapError(() => unavailable));
        }
        publish(token, statement.transactions, fetchedAt);
        return statement.transactions;
      });
      return yield* Effect.raceFirst(fetch, Deferred.await(token.refreshed));
    }),
    { capacity: Infinity, timeToLive: () => 0 },
  );

  const read = (account: Account) => Cache.get(pending, account.tokenFingerprint);
  const reconcile = Effect.fnUntraced(function* (key: string, token: Token) {
    if (!active(token)) {
      const timer = token.timer;
      token.timer = undefined;
      if (timer) yield* Fiber.interrupt(timer);
      return;
    }
    if (token.timer) return;
    const run = Effect.gen(function* () {
      while (active(token)) {
        const wait = token.next - (yield* Clock.currentTimeMillis);
        if (wait > 0) {
          yield* Effect.raceFirst(Effect.sleep(wait), Deferred.await(token.refreshed));
          continue;
        }
        const account = (yield* accounts.list).find((a) => a.tokenFingerprint === key);
        if (!account || !(yield* ready(account, token.listeners.size === 0))) {
          yield* Effect.sleep(demandCheckInterval);
          continue;
        }
        yield* Cache.get(pending, key).pipe(
          Effect.catch(
            Effect.fnUntraced(function* () {
              token.failures = Math.min(5, token.failures + 1);
              token.next = (yield* Clock.currentTimeMillis) + interval * 2 ** token.failures;
              yield* Effect.logWarning("Subscription sync failed. Backing off.");
            }),
          ),
        );
      }
    });
    token.timer = yield* Effect.forkIn(Effect.interruptible(run), scope);
  });

  const watch = (account: Account) => {
    const key = account.tokenFingerprint;
    return Effect.acquireRelease(
      Effect.gen(function* () {
        const queue = yield* Queue.sliding<void>(1);
        const token = state(key);
        token.listeners.add(queue);
        yield* reconcile(key, token);
        return { queue, token };
      }),
      ({ queue, token }) =>
        Effect.suspend(() => {
          token.listeners.delete(queue);
          return reconcile(key, token);
        }),
    ).pipe(Effect.map(({ queue }) => Queue.take(queue)));
  };
  const setWebhooks = Effect.fnUntraced(function* (keys: ReadonlySet<string>) {
    for (const key of keys) state(key);
    for (const [key, token] of tokens) {
      if (token.webhook === keys.has(key)) continue;
      token.webhook = keys.has(key);
      yield* reconcile(key, token);
    }
  });
  const retire = Effect.fnUntraced(function* (key: string) {
    const token = tokens.get(key);
    if (!token) return;
    token.retired = true;
    delete token.rows;
    token.next = 0;
    token.failures = 0;
    yield* reconcile(key, token);
  });
  const reinstate = Effect.fnUntraced(function* (key: string) {
    const token = tokens.get(key);
    if (!token?.retired) return;
    token.retired = false;
    yield* reconcile(key, token);
  });
  return { watch, read, observed, setWebhooks, retire, reinstate };
});

export type SubscriptionSync = Effect.Success<ReturnType<typeof makeSubscriptionSync>>;
