import { ConfigError, failConfig, optionalVar } from "@mcps/core/config/env.js";
import { Clock, ConfigProvider, Effect, FileSystem, Option, Predicate, Redacted, Schema } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { Accounts } from "../accounts.js";
import { accountNameKey, FIELD_RULES, validAccountName } from "../config.js";
import { signatureHeaders, WEBHOOK_TIMEOUT_MS } from "./endpoint.js";

/**
 * Operator-configured HTTPS webhook targets and fail-closed delivery transport.
 *
 * Targets come only from FIO_MCP_WEBHOOK_TARGETS (optional JSON array). Secrets
 * are referenced by `env:NAME` or `file:/absolute/path` and resolved on every
 * send, never cached on `Target` and never echoed in errors or logs.
 */

export const WEBHOOK_TARGETS_VAR = "FIO_MCP_WEBHOOK_TARGETS";
export { WEBHOOK_TIMEOUT_MS };

/** Coarse, stable delivery failure reasons. Never carries raw errors, URLs, response data or secrets. */
export type DeliveryErrorReason =
  | "invalid_payload"
  | "secret_unavailable"
  | "transport_error"
  | "redirect_rejected"
  | "http_status"
  | "timeout"
  | "internal_error";

/**
 * Outcome of one delivery attempt. `status` is the receiver's HTTP status whenever a
 * response arrived (success, non-2xx, or rejected redirect), otherwise null.
 */
export interface DeliveryResult {
  readonly ok: boolean;
  readonly status: number | null;
  readonly error: DeliveryErrorReason | null;
}

export interface Target {
  readonly name: string;
  readonly accounts: readonly string[];
  /** Delivers once and reports a safe outcome; never fails. */
  readonly sendDetailed: (body: string) => Effect.Effect<DeliveryResult>;
  /** `sendDetailed` reduced to whether delivery succeeded. */
  readonly send: (body: string) => Effect.Effect<boolean>;
}

type SecretRef = { readonly kind: "env"; readonly name: string } | { readonly kind: "file"; readonly path: string };

interface ParsedTarget {
  readonly name: string;
  readonly url: string;
  readonly secretRef: SecretRef;
  readonly signingSecretRef: SecretRef;
  readonly accounts: readonly string[];
}

const TARGET_FIELD_RULES = {
  name: `${FIELD_RULES.name} The https:// prefix is reserved for client destinations.`,
  url: "must be an exact https URL without credentials or fragment",
  signingSecretRef: "must reference a separate Standard Webhooks signing key",
  secretRef: "must be 'env:NAME' or 'file:/absolute/path'",
  accounts: "must be a non-empty array of configured account names",
} as const;

type TargetField = keyof typeof TARGET_FIELD_RULES;

const TARGET_FIELDS = Object.keys(TARGET_FIELD_RULES).join(", ");

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
// Printable ASCII without whitespace or control characters, safe in HTTP headers.
const HEADER_TOKEN = /^[\x21-\x7e]+$/;

const RawRecord = Schema.Record(Schema.String, Schema.Unknown);

class DeliveryFailure extends Schema.TaggedError<DeliveryFailure>()("DeliveryFailure", {
  reason: Schema.Literals([
    "invalid_payload",
    "secret_unavailable",
    "transport_error",
    "redirect_rejected",
    "http_status",
    "timeout",
  ]),
  status: Schema.optional(Schema.Int),
}) {}

/** Validates an exact https URL without credentials, fragment, whitespace or control characters. */
function parseWebhookUrl(raw: string): string | undefined {
  if (/[\p{Cc}\s]/u.test(raw)) return undefined;
  if (raw.includes("#")) return undefined;
  const authority = /^https:\/\/([^/?#]*)/.exec(raw)?.[1] ?? "";
  if (authority === "" || authority.includes("@") || authority.includes("\\") || authority.endsWith(":")) {
    return undefined;
  }
  if (!URL.canParse(raw)) return undefined;
  const parsed = new URL(raw);
  if (
    parsed.protocol !== "https:" ||
    parsed.hostname === "" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.hash !== "" ||
    parsed.port === "0"
  ) {
    return undefined;
  }
  return parsed.href;
}

/** Validates `env:NAME` or `file:/absolute/path` without reading the secret. */
function parseSecretRef(raw: string): SecretRef | undefined {
  if (raw.startsWith("env:")) {
    const name = raw.slice(4);
    return ENV_NAME.test(name) ? { kind: "env", name } : undefined;
  }
  if (raw.startsWith("file:")) {
    const path = raw.slice(5);
    if (!path.startsWith("/") || path.startsWith("//") || path.length <= 1 || path.endsWith("/")) return undefined;
    if (/\p{Cc}/u.test(path)) return undefined;
    if (path.split("/").includes("..")) return undefined;
    return { kind: "file", path };
  }
  return undefined;
}

/** Validates one target object, describing failures by field and rule only. */
const parseTarget = Effect.fn("webhooks.parseTarget")(function* (
  raw: unknown,
  index: number,
  configuredAccounts: ReadonlySet<string>,
) {
  const where = `${WEBHOOK_TARGETS_VAR}[${index}]`;
  const label = (field: TargetField) => `${where}.${field}`;
  if (!Schema.is(RawRecord)(raw) || Array.isArray(raw)) {
    return yield* failConfig(
      `Invalid webhook target configuration: ${where} must be an object with fields ${TARGET_FIELDS}`,
    );
  }
  const problems: Array<string> = [];
  if (Object.keys(raw).some((key) => !Object.hasOwn(TARGET_FIELD_RULES, key))) {
    problems.push(`${where} has unknown fields; allowed fields are ${TARGET_FIELDS}`);
  }

  const rawName = raw.name;
  const name =
    Predicate.isString(rawName) && validAccountName(rawName) && !rawName.trim().startsWith("https://")
      ? rawName.trim()
      : undefined;
  if (name === undefined) problems.push(`${label("name")} ${TARGET_FIELD_RULES.name}`);

  const rawUrl = raw.url;
  const url = Predicate.isString(rawUrl) ? parseWebhookUrl(rawUrl) : undefined;
  if (url === undefined) problems.push(`${label("url")} ${TARGET_FIELD_RULES.url}`);

  const rawSecretRef = raw.secretRef;
  const secretRef = Predicate.isString(rawSecretRef) ? parseSecretRef(rawSecretRef) : undefined;
  if (secretRef === undefined) problems.push(`${label("secretRef")} ${TARGET_FIELD_RULES.secretRef}`);

  const signingSecretRef = Predicate.isString(raw.signingSecretRef) ? parseSecretRef(raw.signingSecretRef) : undefined;
  if (!signingSecretRef || raw.signingSecretRef === rawSecretRef)
    problems.push(`${label("signingSecretRef")} ${TARGET_FIELD_RULES.signingSecretRef}`);

  const rawAccounts = raw.accounts;
  const accounts: Array<string> = [];
  if (!Array.isArray(rawAccounts) || rawAccounts.length === 0) {
    problems.push(`${label("accounts")} ${TARGET_FIELD_RULES.accounts}`);
  } else {
    const seen = new Map<string, number>();
    for (const [accountIndex, entry] of rawAccounts.entries()) {
      if (!Predicate.isString(entry) || !configuredAccounts.has(entry)) {
        problems.push(`${label("accounts")}[${accountIndex}] must name a configured account`);
        continue;
      }
      const earlier = seen.get(entry);
      if (earlier !== undefined) {
        problems.push(
          `${label("accounts")}[${accountIndex}] repeats ${label("accounts")}[${earlier}]; account names per target must be unique`,
        );
        continue;
      }
      seen.set(entry, accountIndex);
      accounts.push(entry);
    }
  }

  if (
    problems.length > 0 ||
    name === undefined ||
    url === undefined ||
    secretRef === undefined ||
    signingSecretRef === undefined
  ) {
    return yield* failConfig(`Invalid webhook target configuration: ${problems.join("; ")}`);
  }

  return { name, url, secretRef, signingSecretRef, accounts } satisfies ParsedTarget;
});

/** Extracts a header-safe `deliveryId` from a JSON object payload. */
const parseDeliveryId = (body: string): Effect.Effect<string, DeliveryFailure> =>
  Effect.try({
    try: (): unknown => JSON.parse(body),
    catch: () => new DeliveryFailure({ reason: "invalid_payload" }),
  }).pipe(
    Effect.flatMap((parsed) => {
      if (!Schema.is(RawRecord)(parsed) || Array.isArray(parsed) || !Object.hasOwn(parsed, "deliveryId")) {
        return Effect.fail(new DeliveryFailure({ reason: "invalid_payload" }));
      }
      const deliveryId = parsed.deliveryId;
      if (!Predicate.isString(deliveryId) || !HEADER_TOKEN.test(deliveryId)) {
        return Effect.fail(new DeliveryFailure({ reason: "invalid_payload" }));
      }
      return Effect.succeed(deliveryId);
    }),
  );

/** Resolves the Bearer secret on demand from env or file; never caches or echoes it. */
const resolveSecret = (
  ref: SecretRef,
  configProvider: ConfigProvider.ConfigProvider,
  fs: FileSystem.FileSystem,
): Effect.Effect<Redacted.Redacted<string>, DeliveryFailure> => {
  const read =
    ref.kind === "env"
      ? optionalVar(ref.name).pipe(
          Effect.provideService(ConfigProvider.ConfigProvider, configProvider),
          Effect.mapError(() => new DeliveryFailure({ reason: "secret_unavailable" })),
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.fail(new DeliveryFailure({ reason: "secret_unavailable" })),
              onSome: Effect.succeed,
            }),
          ),
        )
      : fs.readFileString(ref.path).pipe(
          Effect.mapError(() => new DeliveryFailure({ reason: "secret_unavailable" })),
          Effect.map((content) => content.replace(/\r?\n$/, "").trim()),
        );
  return Effect.flatMap(read, (value) =>
    HEADER_TOKEN.test(value)
      ? Effect.succeed(Redacted.make(value))
      : Effect.fail(new DeliveryFailure({ reason: "secret_unavailable" })),
  );
};

const logDeliveryFailure = (targetName: string, reason: DeliveryErrorReason, status?: number) =>
  Effect.logDebug(
    status === undefined
      ? `webhook delivery failed: target=${targetName} reason=${reason}`
      : `webhook delivery failed: target=${targetName} reason=${reason} status=${status}`,
  );

const makeTarget = (
  parsed: ParsedTarget,
  configProvider: ConfigProvider.ConfigProvider,
  fs: FileSystem.FileSystem,
  httpClient: HttpClient.HttpClient,
): Target => {
  const { name, url, secretRef } = parsed;
  const accounts = Object.freeze([...parsed.accounts]);
  const scopedClient = HttpClient.withScope(httpClient);

  const deliver = Effect.fnUntraced(function* (body: string) {
    const deliveryId = yield* parseDeliveryId(body);
    const secret = yield* resolveSecret(secretRef, configProvider, fs);
    const key = Redacted.value(yield* resolveSecret(parsed.signingSecretRef, configProvider, fs));
    const timestamp = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const signature = signatureHeaders(key, deliveryId, body, timestamp);
    if (!signature || key === Redacted.value(secret)) return yield* new DeliveryFailure({ reason: "secret_unavailable" });
    const request = HttpClientRequest.post(url).pipe(
      HttpClientRequest.setHeaders(signature),
      HttpClientRequest.setHeader("authorization", `Bearer ${Redacted.value(secret)}`),
      HttpClientRequest.setHeader("idempotency-key", deliveryId),
      HttpClientRequest.bodyText(body, "application/json"),
    );

    return yield* Effect.scoped(
      Effect.gen(function* () {
        const response = yield* scopedClient.execute(request).pipe(
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
          Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
          Effect.provideService(HttpClient.TracerPropagationEnabled, false),
          Effect.mapError(() => new DeliveryFailure({ reason: "transport_error" })),
        );
        const web = HttpClientResponse.toWeb(response);
        const redirected = Option.isSome(web) && web.value.redirected;
        const finalUrl = response.url;
        const status = response.status;
        const webBody = Option.isSome(web) ? web.value.body : null;
        if (webBody !== null) {
          yield* Effect.tryPromise({
            try: () => webBody.cancel(),
            catch: () => new DeliveryFailure({ reason: "transport_error" }),
          }).pipe(Effect.ignore);
        }
        if (redirected || (finalUrl !== "" && finalUrl !== url) || (status >= 300 && status < 400)) {
          return yield* new DeliveryFailure({ reason: "redirect_rejected", status });
        }
        if (status < 200 || status >= 300) {
          return yield* new DeliveryFailure({ reason: "http_status", status });
        }
        return status;
      }),
    );
  });

  const sendDetailed = (body: string): Effect.Effect<DeliveryResult> =>
    deliver(body).pipe(
      Effect.timeoutOrElse({
        duration: WEBHOOK_TIMEOUT_MS,
        orElse: () => Effect.fail(new DeliveryFailure({ reason: "timeout" })),
      }),
      Effect.map((status): DeliveryResult => ({ ok: true, status, error: null })),
      Effect.catch((failure) =>
        logDeliveryFailure(name, failure.reason, failure.status).pipe(
          Effect.as<DeliveryResult>({ ok: false, status: failure.status ?? null, error: failure.reason }),
        ),
      ),
      Effect.catchDefect(() =>
        logDeliveryFailure(name, "internal_error").pipe(
          Effect.as<DeliveryResult>({ ok: false, status: null, error: "internal_error" }),
        ),
      ),
    );

  const send = (body: string): Effect.Effect<boolean> => sendDetailed(body).pipe(Effect.map((result) => result.ok));

  return Object.freeze({ name, accounts, sendDetailed, send } satisfies Target);
};

/**
 * Reads and validates FIO_MCP_WEBHOOK_TARGETS against configured accounts.
 * Returns an empty array when unset or empty; fails with ConfigError without
 * echoing config values on invalid entries.
 */
export const loadTargets: Effect.Effect<
  readonly Target[],
  ConfigError,
  Accounts | FileSystem.FileSystem | HttpClient.HttpClient
> = Effect.gen(function* () {
  const accountsService = yield* Accounts;
  const fs = yield* FileSystem.FileSystem;
  const httpClient = yield* HttpClient.HttpClient;
  const configProvider = yield* ConfigProvider.ConfigProvider;

  const raw = yield* optionalVar(WEBHOOK_TARGETS_VAR);
  if (Option.isNone(raw)) return [];

  const parsed = yield* Effect.try({
    try: (): unknown => JSON.parse(raw.value),
    // Never echo raw config.
    catch: () => new ConfigError({ detail: `${WEBHOOK_TARGETS_VAR} is not valid JSON` }),
  });

  if (!Array.isArray(parsed)) {
    return yield* failConfig(
      `${WEBHOOK_TARGETS_VAR} must be a JSON array of {name, url, secretRef, signingSecretRef, accounts}`,
    );
  }
  if (parsed.length === 0) return [];

  const configuredAccounts = new Set((yield* accountsService.list).map((account) => account.name));
  const targets = yield* Effect.forEach(parsed, (entry: unknown, index) => parseTarget(entry, index, configuredAccounts));

  const firstIndex = new Map<string, number>();
  for (const [index, target] of targets.entries()) {
    const key = accountNameKey(target.name);
    const earlier = firstIndex.get(key);
    if (earlier !== undefined) {
      return yield* failConfig(
        `${WEBHOOK_TARGETS_VAR}[${index}].name repeats the name of ${WEBHOOK_TARGETS_VAR}[${earlier}]; names must be unique ignoring case after trimming`,
      );
    }
    firstIndex.set(key, index);
  }

  return Object.freeze(targets.map((target) => makeTarget(target, configProvider, fs, httpClient)));
});
