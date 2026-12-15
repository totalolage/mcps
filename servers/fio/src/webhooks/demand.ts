import { Effect } from "effect";
import type { Account } from "../accounts.js";
import { resolveTarget } from "./destinations.js";
import type { Settings } from "./service.js";
import { belongsTo } from "./worker.js";

/**
 * Token fingerprints that at least one transaction subscription needs polled:
 * an enabled subscription on a currently configured account (same id and
 * token fingerprint), whose owner still authorizes it, with a destination
 * that resolves now (an operator target for the account, or a client
 * destination that still opens under the data key).
 *
 * Reads only local state: no Fio or destination requests. Any failure answers
 * no demand, so an unreadable store or grant never causes polling.
 */
export const webhookDemand = (
  settings: Settings | null,
  accounts: readonly Account[],
): Effect.Effect<ReadonlySet<string>> =>
  settings === null || accounts.length === 0
    ? Effect.succeed(new Set<string>())
    : Effect.gen(function* () {
        const { store, targets, dataKey } = settings;
        const demand = new Set<string>();
        // Grant checks read the OAuth tables; ask once per owner and token.
        const grants = new Map<string, boolean>();
        for (const sub of yield* store.list()) {
          if (!sub.enabled || demand.has(sub.fingerprint)) continue;
          const account = accounts.find((candidate) => belongsTo(sub, candidate));
          if (!account || !resolveTarget(sub, account, targets, dataKey)) continue;
          const key = JSON.stringify([sub.owner, sub.fingerprint]);
          let allowed = grants.get(key);
          if (allowed === undefined) {
            allowed = yield* store.authorized(sub);
            grants.set(key, allowed);
          }
          if (allowed) demand.add(sub.fingerprint);
        }
        return demand as ReadonlySet<string>;
      }).pipe(
        Effect.catchCause(() => Effect.succeed<ReadonlySet<string>>(new Set<string>())),
        Effect.withSpan("Webhooks.demand"),
      );
