import { LIMITS } from "@mcps/core/oauth/server.js";
import { Effect, Redacted } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tokenFingerprint } from "../src/accounts.js";
import { makeGrantCheck } from "../src/webhooks/grants.js";
import { memoryDatabase } from "./support/database.js";
import { type OAuthHarness, startOAuth, tokensFor } from "./support/oauth.js";
import { FIO_TOKEN, SAVINGS_TOKEN } from "./support/transport.js";

// End to end through the consent page, like oauth.test.ts.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const MAIN = tokenFingerprint(Redacted.make(FIO_TOKEN));
const SAVINGS = tokenFingerprint(Redacted.make(SAVINGS_TOKEN));

let harness: OAuthHarness;

beforeEach(async () => {
  harness = await startOAuth();
});

afterEach(async () => {
  await harness.close();
});

/** The grant id behind a fresh consent. */
const grantFor = async (consent: Parameters<typeof tokensFor>[1]) => {
  const { clientId } = await tokensFor(harness, consent);
  const grants = await harness.store((store) => store.listGrants(harness.clock.currentTimeMillisUnsafe()));
  const grant = grants.find((found) => found.clientId === clientId);
  if (grant === undefined) throw new Error("no live grant for the client");
  return grant.grantId;
};

const check = (grantId: string, fingerprint: string) =>
  harness.sql(Effect.flatMap(makeGrantCheck(), (allowed) => allowed(grantId, fingerprint)));

describe("makeGrantCheck", () => {
  it("allows a live grant holding fio:read and fio:webhooks for a covered account only", async () => {
    const grantId = await grantFor({ webhooks: true, accounts: ["main"] });
    expect(await check(grantId, MAIN)).toBe(true);
    expect(await check(grantId, SAVINGS)).toBe(false);
    expect(await check("unknown-grant", MAIN)).toBe(false);
  });

  it("refuses a grant without fio:webhooks, also with fio:payments", async () => {
    expect(await check(await grantFor({}), MAIN)).toBe(false);
    expect(await check(await grantFor({ payments: true }), MAIN)).toBe(false);
  });

  it("refuses a revoked grant", async () => {
    const grantId = await grantFor({ webhooks: true });
    expect(await check(grantId, MAIN)).toBe(true);
    await harness.store((store) => store.revokeGrant(grantId, harness.clock.currentTimeMillisUnsafe()));
    expect(await check(grantId, MAIN)).toBe(false);
  });

  it("refuses a grant whose tokens have all expired", async () => {
    const grantId = await grantFor({ webhooks: true });
    harness.clock.advance(LIMITS.refreshTtlMs - 60_000);
    expect(await check(grantId, SAVINGS)).toBe(true);
    harness.clock.advance(120_000);
    expect(await check(grantId, SAVINGS)).toBe(false);
  });

  it("answers false when the OAuth tables cannot be read", async () => {
    const allowed = await Effect.runPromise(
      Effect.flatMap(makeGrantCheck(), (check) => check("any", MAIN)).pipe(Effect.provide(memoryDatabase())),
    );
    expect(allowed).toBe(false);
  });
});
