import { assert, describe, it } from "@effect/vitest";
import { Effect, Redacted } from "effect";
import { toAccount } from "../src/accounts.js";
import { InvalidInput } from "../src/errors.js";
import { webhookDemand } from "../src/webhooks/demand.js";
import { sealEndpoint } from "../src/webhooks/destinations.js";
import type { Settings } from "../src/webhooks/service.js";
import type { Subscription, WebhookStore } from "../src/webhooks/store.js";
import type { Target } from "../src/webhooks/targets.js";

const account = (name: string, id: string, token: string) =>
  toAccount({ name, token: Redacted.make(token), accountNumber: undefined, currency: undefined }, id);
const business = account("Business", "env:0", "business-token");
const savings = account("Savings", "env:1", "savings-token");
const routine: Target = {
  name: "routine",
  accounts: ["Business", "Savings"],
  sendDetailed: () => Effect.die("no delivery while checking demand"),
  send: () => Effect.die("no delivery while checking demand"),
};
const dataKey = Redacted.make(new Uint8Array(32).fill(3));

const sub = (over: Partial<Subscription> = {}): Subscription => ({
  owner: "local",
  sealed: null,
  id: `whk_${Math.random().toString(16).slice(2)}`,
  accountId: business.id,
  fingerprint: business.tokenFingerprint,
  target: "routine",
  filter: {},
  enabled: true,
  revision: 1,
  createdAt: 0,
  pending: 0,
  dead: 0,
  ...over,
});

/** A store answering `list` and `authorized` only, counting grant checks. */
const settingsFor = (
  subs: readonly Subscription[],
  options: { granted?: ReadonlySet<string>; key?: Settings["dataKey"]; list?: WebhookStore["list"] } = {},
) => {
  const checks: string[] = [];
  const store = {
    list: options.list ?? (() => Effect.succeed(subs)),
    authorized: (s: Subscription) =>
      Effect.sync(() => {
        checks.push(s.owner);
        return s.owner === "local" || options.granted?.has(s.owner) === true;
      }),
  } as unknown as WebhookStore;
  const settings: Settings = { store, targets: [routine], dataKey: "key" in options ? options.key : dataKey };
  return { settings, checks };
};

const demand = (settings: Settings | null, accounts = [business, savings]) =>
  webhookDemand(settings, accounts).pipe(Effect.map((set) => [...set].sort()));

describe("webhookDemand", () => {
  it.effect("is empty without webhooks or accounts", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* demand(null), []);
      assert.deepStrictEqual(yield* demand(settingsFor([sub()]).settings, []), []);
    }),
  );

  it.effect("demands each fingerprint once for enabled local subscriptions to a configured target", () =>
    Effect.gen(function* () {
      const { settings } = settingsFor([
        sub(),
        sub(),
        sub({ accountId: savings.id, fingerprint: savings.tokenFingerprint }),
      ]);
      assert.deepStrictEqual(yield* demand(settings), [business.tokenFingerprint, savings.tokenFingerprint].sort());
    }),
  );

  it.effect("ignores disabled, rebound, removed and untargeted subscriptions", () =>
    Effect.gen(function* () {
      const { settings } = settingsFor([
        sub({ enabled: false }),
        // The account's token rotated since the subscription was created.
        sub({ fingerprint: "old-fingerprint" }),
        // Same token, but under another account id.
        sub({ accountId: "env:9" }),
        sub({ target: "unknown" }),
      ]);
      assert.deepStrictEqual(yield* demand(settings), []);
      // A target that does not list the account does not resolve for it.
      const narrow = settingsFor([sub()]).settings;
      assert.deepStrictEqual(yield* demand({ ...narrow, targets: [{ ...routine, accounts: ["Savings"] }] }), []);
    }),
  );

  it.effect("needs a still-authorized grant and checks it once per owner and token", () =>
    Effect.gen(function* () {
      const { settings, checks } = settingsFor(
        [sub({ owner: "revoked" }), sub({ owner: "revoked" }), sub({ owner: "live" }), sub({ owner: "live" })],
        { granted: new Set(["live"]) },
      );
      assert.deepStrictEqual(yield* demand(settings), [business.tokenFingerprint]);
      assert.deepStrictEqual(checks, ["revoked", "live"]);
      const denied = settingsFor([sub({ owner: "revoked" })]);
      assert.deepStrictEqual(yield* demand(denied.settings), []);
    }),
  );

  it.effect("counts client destinations only while they open under the data key", () =>
    Effect.gen(function* () {
      const destination = yield* sealEndpoint(
        { url: "https://hooks.example.com/fio", signingSecret: `whsec_${Buffer.alloc(32, 7).toString("base64")}` },
        "grant-1",
        business,
        dataKey,
      );
      const client = sub({ owner: "grant-1", target: destination.name, sealed: destination.sealed });
      const granted = new Set(["grant-1"]);
      assert.deepStrictEqual(yield* demand(settingsFor([client], { granted }).settings), [business.tokenFingerprint]);
      // Without the key, under another key, tampered, or bound to another owner, it cannot deliver.
      assert.deepStrictEqual(yield* demand(settingsFor([client], { granted, key: undefined }).settings), []);
      const other = Redacted.make(new Uint8Array(32).fill(4));
      assert.deepStrictEqual(yield* demand(settingsFor([client], { granted, key: other }).settings), []);
      const tampered = sub({ ...client, sealed: `${destination.sealed.slice(0, -4)}AAAA` });
      assert.deepStrictEqual(yield* demand(settingsFor([tampered], { granted }).settings), []);
      const moved = sub({ ...client, owner: "grant-2" });
      assert.deepStrictEqual(
        yield* demand(settingsFor([moved], { granted: new Set(["grant-2"]) }).settings),
        [],
      );
    }),
  );

  it.effect("fails closed when the store fails or dies", () =>
    Effect.gen(function* () {
      const failing = settingsFor([], { list: () => Effect.fail(new InvalidInput({ detail: "db" })) as never }).settings;
      assert.deepStrictEqual(yield* demand(failing), []);
      const dying = settingsFor([], { list: () => Effect.die("db") }).settings;
      assert.deepStrictEqual(yield* demand(dying), []);
      const grantDies = settingsFor([sub()]).settings;
      const store = { ...grantDies.store, authorized: () => Effect.die("grant") } as unknown as WebhookStore;
      assert.deepStrictEqual(yield* demand({ ...grantDies, store }), []);
    }),
  );
});
