import { createHmac } from "node:crypto";
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import type { ClientRequest, IncomingMessage } from "node:http";
import { Agent, request as httpsRequest, type RequestOptions } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { Clock, Effect, Predicate, Schema } from "effect";
import type { DeliveryErrorReason, DeliveryResult, Target } from "./targets.js";

/**
 * Client-defined HTTPS webhook endpoints signed per Standard Webhooks v1 by default,
 * or in the Stripe-compatible `t=<unix>,v1=<hex>` format when `signatureScheme`
 * is `"stripe"`.
 *
 * Standard scheme: signs `${webhook-id}.${webhook-timestamp}.${body}` with
 * HMAC-SHA256 under the base64 key of a `whsec_` secret and sends exactly the
 * signed bytes. Stripe scheme: signs `${webhook-timestamp}.${body}` keyed with
 * the raw UTF-8 bytes of the full stored `whsec_` string and emits the hex MAC
 * under `webhook-signature: t=<ts>,v1=<hex>`. Both schemes still send the exact
 * JSON bytes. Endpoints may only reach public addresses: IP literals are
 * checked when validated and DNS answers are checked and pinned at connection
 * time. The URL, signing secret and bearer token stay inside the closure of
 * the returned Target and never appear in its fields, logs, errors or traces.
 */

/** Which header format the endpoint receiver expects. */
export type SignatureScheme = "standard" | "stripe";

const isSignatureScheme = (value: unknown): value is SignatureScheme =>
  value === "standard" || value === "stripe";

/** Normalizes a stored scheme: default to "standard" when absent, undefined when present but invalid. */
const resolveScheme = (value: unknown): SignatureScheme | undefined => {
  if (value === undefined) return "standard";
  return isSignatureScheme(value) ? value : undefined;
};

/** Client-supplied endpoint configuration. Validate with `validEndpoint` before use. */
export interface Endpoint {
  readonly url: string;
  readonly signingSecret: string;
  readonly bearerToken?: string | undefined;
  readonly signatureScheme?: SignatureScheme | undefined;
}

const ENDPOINT_KEYS: ReadonlySet<string> = new Set(["url", "signingSecret", "bearerToken", "signatureScheme"]);
export const WEBHOOK_TIMEOUT_MS = 10_000;
const MAX_URL_LENGTH = 2048;
const MAX_BEARER_LENGTH = 4096;
const MAX_DELIVERY_ID_LENGTH = 256;
const MIN_KEY_BYTES = 24;
const MAX_KEY_BYTES = 64;
const MAX_RESPONSE_HEADER_BYTES = 16 * 1024;
const SECRET_PREFIX = "whsec_";
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
// Printable ASCII without whitespace or control characters, safe in HTTP headers.
const HEADER_TOKEN = /^[\x21-\x7e]+$/;
const USER_AGENT = "fio-mcp-webhooks/1";

// IANA IPv4 special-purpose and non-unicast ranges.
const NONPUBLIC_V4 = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  NONPUBLIC_V4.addSubnet(network, prefix, "ipv4");
}

// IPv6 must be global unicast (2000::/3). That excludes loopback, unspecified,
// IPv4-mapped/compatible, NAT64 (64:ff9b::/96), ULA, link-local and multicast.
const GLOBAL_V6 = new BlockList();
GLOBAL_V6.addSubnet("2000::", 3, "ipv6");
// Special-purpose ranges inside 2000::/3, including Teredo and 6to4 which embed IPv4.
const NONPUBLIC_V6 = new BlockList();
for (const [network, prefix] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
] as const) {
  NONPUBLIC_V6.addSubnet(network, prefix, "ipv6");
}

/** True only for a public unicast IPv4 or global unicast IPv6 address without zone. */
export function isPublicAddress(address: string): boolean {
  if (address.includes("%")) return false;
  const family = isIP(address);
  if (family === 4) return !NONPUBLIC_V4.check(address, "ipv4");
  if (family === 6) return GLOBAL_V6.check(address, "ipv6") && !NONPUBLIC_V6.check(address, "ipv6");
  return false;
}

interface ParsedEndpointUrl {
  /** Host without IPv6 brackets. */
  readonly hostname: string;
  readonly ipLiteral: boolean;
  readonly port: number;
  readonly path: string;
}

/** Parses an exact public https URL without credentials, fragment, whitespace or control characters. */
function parseEndpointUrl(raw: string): ParsedEndpointUrl | undefined {
  if (raw.length === 0 || raw.length > MAX_URL_LENGTH) return undefined;
  if (/[\p{Cc}\s]/u.test(raw) || raw.includes("#")) return undefined;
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
  const bracketed = parsed.hostname.startsWith("[") && parsed.hostname.endsWith("]");
  const hostname = bracketed ? parsed.hostname.slice(1, -1) : parsed.hostname;
  const ipLiteral = isIP(hostname) !== 0;
  if (ipLiteral && !isPublicAddress(hostname)) return undefined;
  const bare = hostname.toLowerCase().replace(/\.$/, "");
  if (!ipLiteral && (bare === "localhost" || bare.endsWith(".localhost"))) return undefined;
  return {
    hostname,
    ipLiteral,
    port: parsed.port === "" ? 443 : Number(parsed.port),
    path: `${parsed.pathname}${parsed.search}`,
  };
}

/** Decodes a `whsec_` secret into its HMAC key, or undefined when malformed or out of range. */
function decodeSigningKey(secret: string): Buffer | undefined {
  if (!secret.startsWith(SECRET_PREFIX)) return undefined;
  const encoded = secret.slice(SECRET_PREFIX.length);
  if (encoded.length > 88 || encoded.length === 0 || !BASE64.test(encoded)) return undefined;
  const key = Buffer.from(encoded, "base64");
  return key.toString("base64") === encoded && key.length >= MIN_KEY_BYTES && key.length <= MAX_KEY_BYTES ? key : undefined;
}

const validBearerToken = (value: unknown): boolean =>
  value === undefined || (Predicate.isString(value) && value.length <= MAX_BEARER_LENGTH && HEADER_TOKEN.test(value));

/**
 * Strictly validates an endpoint: only the keys url, signingSecret, bearerToken and signatureScheme;
 * a public https URL; a `whsec_` base64 key of 24 to 64 bytes; an optional header-safe bearer token;
 * an optional signatureScheme of "standard" (default) or "stripe".
 */
export function validEndpoint(value: unknown): value is Endpoint {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  if (Object.getOwnPropertySymbols(value).length > 0) return false;
  const keys = Object.keys(value);
  if (keys.some((key) => !ENDPOINT_KEYS.has(key))) return false;
  const record = value as Record<string, unknown>;
  const { url, signingSecret, bearerToken, signatureScheme } = record;
  return (
    Predicate.isString(url) &&
    parseEndpointUrl(url) !== undefined &&
    Predicate.isString(signingSecret) &&
    decodeSigningKey(signingSecret) !== undefined &&
    bearerToken !== signingSecret && validBearerToken(bearerToken) &&
    (signatureScheme === undefined || isSignatureScheme(signatureScheme))
  );
}

const standardSignature = (key: Buffer, deliveryId: string, timestamp: number, body: Uint8Array): string =>
  `v1,${createHmac("sha256", key).update(`${deliveryId}.${timestamp}.`, "utf8").update(body).digest("base64")}`;

const stripeSignature = (secret: string, timestamp: number, body: Uint8Array): string => {
  const mac = createHmac("sha256", Buffer.from(secret, "utf8"))
    .update(`${timestamp}.`, "utf8")
    .update(body)
    .digest("hex");
  return `t=${timestamp},v1=${mac}`;
};

const signedHeaders = (
  signingSecret: string,
  key: Buffer,
  deliveryId: string,
  body: Uint8Array,
  timestamp: number,
  scheme: SignatureScheme,
) => {
  const seconds = Math.trunc(timestamp);
  const signature =
    scheme === "stripe"
      ? stripeSignature(signingSecret, seconds, body)
      : standardSignature(key, deliveryId, seconds, body);
  return {
    "webhook-id": deliveryId,
    "webhook-timestamp": String(seconds),
    "webhook-signature": signature,
  };
};

/**
 * Signature headers for `body` (signed as its UTF-8 bytes) at `timestamp` (Unix seconds).
 *
 * `scheme` defaults to `"standard"`: Standard Webhooks v1 over
 * `${webhook-id}.${webhook-timestamp}.${body}`, HMAC-SHA256 under the base64-decoded
 * `whsec_` key, emitted as `webhook-signature: v1,<base64>`.
 *
 * `scheme: "stripe"`: HMAC-SHA256 of `${webhook-timestamp}.${body}` keyed with the raw
 * UTF-8 bytes of the full stored `whsec_` string, emitted as `webhook-signature:
 * t=<unix>,v1=<hex>`. `webhook-id` and `webhook-timestamp` are still included for
 * idempotency and debugging, but the receiver only needs `webhook-signature` to verify.
 *
 * The caller must send exactly those bytes and pass a secret accepted by `validEndpoint`;
 * invalid secrets yield no headers and must stop delivery.
 */
export function signatureHeaders(
  signingSecret: string,
  deliveryId: string,
  body: string,
  timestamp: number,
  scheme: SignatureScheme = "standard",
): Record<string, string> | undefined {
  const key = decodeSigningKey(signingSecret);
  return key && signedHeaders(signingSecret, key, deliveryId, Buffer.from(body, "utf8"), timestamp, scheme);
}

/** dns.lookup with `all: true`, injectable for tests. */
export type LookupAll = (
  hostname: string,
  options: { readonly all: true; readonly order: "verbatim" },
  callback: (error: NodeJS.ErrnoException | null, addresses: ReadonlyArray<LookupAddress>) => void,
) => void;

/** Network primitives used by endpoint targets; tests substitute mocks. */
export interface EndpointTransport {
  readonly request: (options: RequestOptions, onResponse: (response: IncomingMessage) => void) => ClientRequest;
  readonly lookup: LookupAll;
}

export const nodeEndpointTransport: EndpointTransport = {
  request: (options, onResponse) => httpsRequest(options, onResponse),
  lookup: (hostname, options, callback) => dnsLookup(hostname, { all: true, order: options.order }, callback),
};

const rejectedAddress = (): NodeJS.ErrnoException =>
  Object.assign(new Error("webhook endpoint address rejected"), { code: "EADDRNOTPUBLIC" });

/**
 * A net `lookup` that resolves once, rejects the whole answer if any address is not
 * public, and hands only the validated addresses to the connection.
 */
export const pinnedLookup =
  (lookup: LookupAll): LookupFunction =>
  (hostname, options, callback) => {
    lookup(hostname, { all: true, order: "verbatim" }, (error, answer) => {
      if (error !== null) {
        callback(error, "", 0);
        return;
      }
      let family = 0;
      if (options.family === 4 || options.family === "IPv4") family = 4;
      if (options.family === 6 || options.family === "IPv6") family = 6;
      if (answer.length === 0 || answer.some((entry) => !isPublicAddress(entry.address))) {
        callback(rejectedAddress(), "", 0);
        return;
      }
      const addresses = answer
        .filter((entry) => family === 0 || entry.family === family)
        .map((entry) => ({ address: entry.address, family: entry.family }));
      const first = addresses[0];
      if (first === undefined) {
        callback(rejectedAddress(), "", 0);
        return;
      }
      if (options.all === true) callback(null, addresses);
      else callback(null, first.address, first.family);
    });
  };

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

const RawRecord = Schema.Record(Schema.String, Schema.Unknown);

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
      if (
        !Predicate.isString(deliveryId) ||
        deliveryId.length > MAX_DELIVERY_ID_LENGTH ||
        !HEADER_TOKEN.test(deliveryId)
      ) {
        return Effect.fail(new DeliveryFailure({ reason: "invalid_payload" }));
      }
      return Effect.succeed(deliveryId);
    }),
  );

const logDeliveryFailure = (targetName: string, reason: DeliveryErrorReason, status?: number) =>
  Effect.logDebug(
    status === undefined
      ? `webhook delivery failed: target=${targetName} reason=${reason}`
      : `webhook delivery failed: target=${targetName} reason=${reason} status=${status}`,
  );

/** One POST of `bytes`; resolves with a 2xx status, destroys the request on interruption. */
const post = (
  transport: EndpointTransport,
  url: ParsedEndpointUrl,
  headers: Readonly<Record<string, string>>,
  bytes: Uint8Array,
): Effect.Effect<number, DeliveryFailure> =>
  Effect.callback<number, DeliveryFailure>((resume) => {
    let settled = false;
    let request: ClientRequest | undefined;
    const finish = (outcome: Effect.Effect<number, DeliveryFailure>) => {
      if (settled) return;
      settled = true;
      request?.destroy();
      resume(outcome);
    };
    const transportError = () => finish(Effect.fail(new DeliveryFailure({ reason: "transport_error" })));

    const options: RequestOptions = {
      method: "POST",
      protocol: "https:",
      hostname: url.hostname,
      port: url.port,
      path: url.path,
      headers: { ...headers },
      // Dedicated agent: no pooling, no TLS session reuse, no environment proxy.
      agent: new Agent({ keepAlive: false, maxCachedSessions: 0 }),
      lookup: pinnedLookup(transport.lookup),
      rejectUnauthorized: true,
      minVersion: "TLSv1.2",
      maxHeaderSize: MAX_RESPONSE_HEADER_BYTES,
      insecureHTTPParser: false,
      ...(url.ipLiteral ? {} : { servername: url.hostname }),
    };

    try {
      request = transport.request(options, (response) => {
        const status = response.statusCode ?? 0;
        // Only the status matters; never read or retain the response body.
        response.destroy();
        if (status >= 300 && status < 400) {
          finish(Effect.fail(new DeliveryFailure({ reason: "redirect_rejected", status })));
        } else if (status < 200 || status >= 300) {
          finish(Effect.fail(new DeliveryFailure({ reason: "http_status", status })));
        } else {
          finish(Effect.succeed(status));
        }
      });
    } catch {
      transportError();
      return;
    }
    const active = request;
    active.on("error", transportError);
    active.end(bytes);
    return Effect.sync(() => {
      settled = true;
      active.destroy();
    });
  });

/**
 * Builds a Target delivering to one client-defined endpoint for one account.
 * The endpoint should already have passed `validEndpoint`; if it did not, every send
 * fails closed without network access.
 */
export function makeEndpointTarget(
  endpoint: Endpoint,
  name: string,
  account: string,
  transport: EndpointTransport = nodeEndpointTransport,
): Target {
  const url = Predicate.isString(endpoint.url) ? parseEndpointUrl(endpoint.url) : undefined;
  const signingSecret = Predicate.isString(endpoint.signingSecret) ? endpoint.signingSecret : "";
  const key = signingSecret ? decodeSigningKey(signingSecret) : undefined;
  const bearer = endpoint.bearerToken;
  const bearerOk = bearer !== endpoint.signingSecret && validBearerToken(bearer);
  const scheme: SignatureScheme | undefined = resolveScheme(endpoint.signatureScheme);
  const accounts = Object.freeze([account]);

  const deliver = Effect.fnUntraced(function* (body: string) {
    const deliveryId = yield* parseDeliveryId(body);
    if (url === undefined) return yield* new DeliveryFailure({ reason: "transport_error" });
    if (key === undefined || !bearerOk || scheme === undefined)
      return yield* new DeliveryFailure({ reason: "secret_unavailable" });
    const bytes = Buffer.from(body, "utf8");
    const timestamp = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const headers: Record<string, string> = {
      ...signedHeaders(signingSecret, key, deliveryId, bytes, timestamp, scheme),
      "idempotency-key": deliveryId,
      "content-type": "application/json",
      "content-length": String(bytes.length),
      "user-agent": USER_AGENT,
    };
    if (bearer !== undefined) headers.authorization = `Bearer ${bearer}`;
    return yield* post(transport, url, headers, bytes);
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
}
