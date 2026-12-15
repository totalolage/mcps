import { makeOAuthStore } from "@mcps/core/oauth/store.js";
import { Clock, Effect } from "effect";
import { WEBHOOK_SCOPES } from "../mcp/permissions.js";

/**
 * Whether an OAuth grant still authorizes a transaction subscription it
 * created: the grant is live (not revoked, with a usable token or code, as
 * /admin lists grants), it still covers the account (by token fingerprint)
 * and it holds every scope in WEBHOOK_SCOPES.
 */
export type GrantCheck = (grantId: string, fingerprint: string) => Effect.Effect<boolean>;

/**
 * Builds the check over the OAuth tables in the server database. Any failure
 * to read them answers false: a subscription whose authorization cannot be
 * confirmed does not deliver.
 */
export const makeGrantCheck = Effect.fn("GrantCheck.make")(function* () {
  const store = yield* makeOAuthStore();
  const check: GrantCheck = (grantId, fingerprint) =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap(store.listGrants),
      Effect.map((grants) => {
        const grant = grants.find((found) => found.grantId === grantId);
        return (
          grant?.resources.includes(fingerprint) === true &&
          WEBHOOK_SCOPES.every((scope) => grant.scopes.includes(scope))
        );
      }),
      Effect.orElseSucceed(() => false),
      Effect.catchDefect(() => Effect.succeed(false)),
    );
  return check;
});
