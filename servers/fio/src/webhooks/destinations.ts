import { randomBytes } from "node:crypto";
import { Effect, Result } from "effect";
import type { Account } from "../accounts.js";
import { type CacheSealing, openValue, sealValue } from "../cache/encryption.js";
import { InvalidInput } from "../errors.js";
import { type Endpoint, makeEndpointTarget, validEndpoint } from "./endpoint.js";
import type { Destination, Subscription } from "./store.js";
import type { Target } from "./targets.js";

type Key = CacheSealing["dataKey"];

export const targetFor = (targets: readonly Target[], account: Account, name: string) =>
  targets.find((target) => target.name === name && target.accounts.includes(account.name));

// Bind encrypted credentials to their immutable owner, account and destination identifier.
const context = (owner: string, account: Account, name: string) =>
  JSON.stringify([owner, account.id, account.tokenFingerprint, name]);

function openEndpoint(sub: Subscription, account: Account, key: Key): Endpoint | undefined {
  const raw = Result.getOrNull(
    openValue(key, "webhook_endpoints", "settings", context(sub.owner, account, sub.target), undefined, sub.sealed),
  );
  if (!raw) return undefined;
  try {
    const endpoint: unknown = JSON.parse(raw);
    return validEndpoint(endpoint) ? endpoint : undefined;
  } catch {
    return undefined;
  }
}

export function resolveTarget(sub: Subscription, account: Account, targets: readonly Target[], key: Key) {
  if (sub.sealed === null) return targetFor(targets, account, sub.target);
  const endpoint = openEndpoint(sub, account, key);
  return endpoint && makeEndpointTarget(endpoint, sub.target, account.name);
}

export const sealEndpoint = Effect.fnUntraced(function* (
  endpoint: Endpoint,
  owner: string,
  account: Account,
  key: Key,
  previous?: Subscription,
) {
  if (!key)
    return yield* new InvalidInput({
      detail: "Client destinations require OAuth or trusted stdio and FIO_MCP_DATA_KEY_FILE.",
    });
  if (!validEndpoint(endpoint))
    return yield* new InvalidInput({
      detail: "Invalid public HTTPS endpoint, Standard Webhooks signing key or bearer token.",
    });
  const prior = previous?.sealed ? openEndpoint(previous, account, key) : undefined;
  // A URL change creates a new identity, so old payloads can never be replayed to another URL.
  const name =
    previous && prior?.url === endpoint.url
      ? previous.target
      : `https://${new URL(endpoint.url).host}#${randomBytes(12).toString("hex")}`;
  const sealed = yield* sealValue(
    key,
    "webhook_endpoints",
    "settings",
    context(owner, account, name),
    undefined,
    JSON.stringify(endpoint),
  );
  if (!sealed) return yield* new InvalidInput({ detail: "Could not protect webhook settings." });
  return { name, sealed } satisfies Destination;
});
