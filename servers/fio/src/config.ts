import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { boolVar, intVar, optionalVar, secretVar } from "@mcps/core/config/env.js";
import {
  loadAdminAllowedNetworks,
  loadAdminListener,
  loadAllowedHosts,
  loadAllowedOrigins,
  loadListenAddress,
  loadOAuthCredentials,
  loadTrustedProxies,
} from "@mcps/core/config/http.js";
import { readDataKeyFile, readTotpSecretFile } from "@mcps/core/config/secret-files.js";
import type { PasswordHash } from "@mcps/core/oauth/crypto.js";
import { Config, Context, Effect, type FileSystem, Layer, Option, Predicate, Redacted, Schema } from "effect";
import type { IpNetwork } from "effect/net";
import { ConfigError } from "./errors.js";
import { FIO_APP, parseFioBaseUrl } from "./identity.js";
/**
 * Configuration from the environment, through Effect's ConfigProvider.
 *
 * Secrets (FIO tokens) come from a variable or from a file named by its
 * `_FILE` twin, never both, and are held as `Redacted`; the admin password
 * hash and the data key come from files only.
 *
 * With OAuth over HTTP the FIO accounts live in the database (encrypted
 * with the data key, managed at /admin); FIO_TOKEN / FIO_ACCOUNTS are then
 * optional and only seed an empty database once (src/account-store.ts),
 * which reads them only then.
 * Diagnostics name the variable, field, or path, never a value: a misplaced
 * token must not reach stderr.
 */

export interface AccountConfig {
  /** Name the model uses to pick an account; never the token. */
  readonly name: string;
  readonly token: Redacted.Redacted<string>;
  /** FIO account number (payer `accountFrom` for payment orders). */
  readonly accountNumber: string | undefined;
  /** Account currency (ISO 4217), the default order currency. */
  readonly currency: string | undefined;
}

export type TransportConfig =
  | { readonly kind: "stdio" }
  | {
      readonly kind: "http";
      readonly host: string;
      readonly port: number;
      readonly auth: HttpAuthConfig;
      /** Exact Origin values accepted on /mcp. Requests without Origin are accepted. */
      readonly allowedOrigins: ReadonlyArray<string>;
      /** Accepted Host header values (host or host:port). Empty accepts any. */
      readonly allowedHosts: ReadonlyArray<string>;
      /**
       * Reverse proxies whose X-Forwarded-For names the client address for
       * login and authorization throttling. Empty trusts no one.
       */
      readonly trustedProxies: ReadonlyArray<IpNetwork.IpNetwork>;
      /**
       * FIO_MCP_ADMIN_ALLOWED_CIDRS (optional, comma-separated, the syntax of
       * FIO_MCP_TRUSTED_PROXIES): client networks allowed to reach /admin and
       * everything below it and the OAuth sign-in pages (GET /authorize,
       * GET|POST /login, GET|POST /consent). Other clients get 404. The client
       * address follows the trusted-proxy rules. Empty or unset: no
       * restriction. Never affects /mcp, /token, /register, /revoke,
       * /.well-known/* or /healthz.
       */
      readonly adminAllowedNetworks?: ReadonlyArray<IpNetwork.IpNetwork> | undefined;
      /**
       * FIO_MCP_ADMIN_PORT (optional, 1-65535) and FIO_MCP_ADMIN_HOST
       * (default 127.0.0.1, only with the port): a second listener that alone
       * serves /admin (OAuth mode only); the main listener then answers 404
       * there. The OAuth sign-in pages stay on the main listener, where the
       * issuer points. The admin session cookie is `Secure` with
       * `Path=/admin`, so browsers only send it over https: the admin listener
       * must also sit behind a TLS-terminating proxy, reached at the public
       * origin (the admin forms check Origin against FIO_MCP_PUBLIC_URL, and
       * FIO_MCP_ALLOWED_HOSTS applies here too). Unset: /admin is served on
       * the main listener.
       */
      readonly adminListener?: { readonly host: string; readonly port: number } | undefined;
    };

/** The HTTP transport settings; core's HttpTransportConfig is a subset. */
export type HttpTransportConfig = Extract<TransportConfig, { readonly kind: "http" }>;

/**
 * How /mcp is protected. `oauth`: the embedded authorization server
 * (FIO_MCP_PUBLIC_URL + FIO_MCP_ADMIN_PASSWORD_HASH_FILE). `unauthenticated`:
 * FIO_MCP_ALLOW_UNAUTHENTICATED=true, every caller has full access.
 */
export type HttpAuthConfig =
  | {
      readonly kind: "oauth";
      /** The public origin: OAuth issuer; the resource is this plus /mcp. */
      readonly publicUrl: string;
      /** The bootstrap hash; a password changed at /admin (stored in the database) takes precedence. */
      readonly passwordHash: Redacted.Redacted<PasswordHash>;
      /** AES-256-GCM key (FIO_MCP_DATA_KEY_FILE) for the FIO tokens in the database. */
      readonly dataKey: Redacted.Redacted<Uint8Array>;
      /** FIO_TOKEN / FIO_ACCOUNTS, read only if the database needs them. */
      readonly accountSeed: AccountSeed;
      /** FIO_MCP_ADMIN_TOTP_SECRET_FILE: the admin second factor's secret; absent when TOTP is off. */
      readonly totpSecret?: Redacted.Redacted<Uint8Array>;
    }
  | {
      readonly kind: "unauthenticated";
      /**
       * FIO_MCP_ALLOW_UNAUTHENTICATED_ON_NETWORK=true: the host is not a
       * loopback address, and the warning repeats every 10 minutes.
       */
      readonly onNetwork?: boolean | undefined;
    };

/**
 * The accounts FIO_TOKEN / FIO_ACCOUNTS (or their _FILE variants) would
 * import in HTTP mode with OAuth. They are read and validated only when the
 * database has no accounts and was never edited (src/account-store.ts), so
 * once it holds the accounts, a stale, broken or deleted seed cannot stop
 * startup.
 */
export interface AccountSeed {
  /** Whether a seed variable is set; says nothing about its value. */
  readonly configured: boolean;
  /** Reads and validates the seed with the stdio rules. */
  readonly load: Effect.Effect<ReadonlyArray<AccountConfig>, ConfigError>;
}

/** A seed that is already read (tests). */
export const accountSeedOf = (accounts: ReadonlyArray<AccountConfig>): AccountSeed => ({
  configured: accounts.length > 0,
  load: Effect.succeed(accounts),
});

export interface CacheConfig {
  readonly enabled: boolean;
  readonly dbPath: string;
  readonly syncOnStartup: boolean;
  /** 0 disables periodic sync. */
  readonly syncIntervalMinutes: number;
  /** First day the initial backfill asks for (YYYY-MM-DD). */
  readonly backfillFrom: string;
  /** Incremental sync re-fetches this many days before the newest covered day. */
  readonly overlapDays: number;
  /** A cached day fetched less than this long ago counts as fresh. */
  readonly maxAgeMinutes: number;
  /** FIO_CACHE_ENCRYPT: seal the cached free-text and identifying columns with `dataKey` (src/cache/encryption.ts). */
  readonly encrypt: boolean;
  /**
   * The data key (FIO_MCP_DATA_KEY_FILE) the cache seals with, or opens rows
   * sealed earlier with. Always set when `encrypt` is; undefined when the
   * variable is not set.
   */
  readonly dataKey: Redacted.Redacted<Uint8Array> | undefined;
}

export interface AppConfigShape {
  /**
   * Accounts from FIO_TOKEN / FIO_ACCOUNTS. Never empty for stdio and
   * unauthenticated HTTP; empty with OAuth, where the database is
   * authoritative and these only seed it (`auth.accountSeed`).
   */
  readonly accounts: ReadonlyArray<AccountConfig>;
  /** Every configured secret that must never leave the process: the FIO tokens. */
  readonly secrets: ReadonlyArray<Redacted.Redacted<string>>;
  readonly baseUrl: string;
  /** Minimum spacing between requests with the same token. */
  readonly rateLimitIntervalMs: number;
  /** Longest an interactive call may wait for a rate-limit slot before failing fast. */
  readonly maxWaitMs: number;
  /** Per-request HTTP timeout. */
  readonly requestTimeoutMs: number;
  /** Largest response body FioApi reads. Fixed in production (MAX_RESPONSE_BYTES); tests lower it. */
  readonly maxResponseBytes: number;
  readonly transport: TransportConfig;
  readonly cache: CacheConfig;
  /**
   * FIO_MCP_MARKER_TOOLS (SEC-10). `disabled` leaves out get_new_transactions
   * and set_download_marker, the tools that move the token's download marker
   * in the bank. Absent means `enabled`.
   */
  readonly markerTools?: MarkerTools;
}

export type MarkerTools = "enabled" | "disabled";

export const DEFAULT_BASE_URL = "https://fioapi.fio.cz/v1/rest";
export const DEFAULT_RATE_LIMIT_INTERVAL_MS = 30_000;
/** FIO allows one request per token every 30 s; the environment cannot configure less. */
export const MIN_RATE_LIMIT_INTERVAL_MS = 30_000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;
/** Largest response body FioApi reads. Not read from the environment. */
export const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
export const DEFAULT_ACCOUNT_NAME = "default";
export const MIN_TOKEN_LENGTH = 32;
export const DEFAULT_HTTP_HOST = "0.0.0.0";
export const DEFAULT_HTTP_PORT = 3000;
/** Earliest day the initial backfill asks for; FIO serves what the account has. */
export const DEFAULT_BACKFILL_FROM = "2000-01-01";
export const DEFAULT_OVERLAP_DAYS = 10;
export const DEFAULT_CACHE_MAX_AGE_MINUTES = 60;
export const MIN_SYNC_INTERVAL_MINUTES = 5;

// Control and format characters (Cc, Cf: e.g. U+200B, U+202E) and line or
// paragraph separators are invisible or reorder text, so a name could look
// like another one on the consent page.
const ACCOUNT_NAME_INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
// URL-safe characters only: tokens go into URL paths, and protocol-level
// redaction can then never cut through JSON or SSE framing.
export const TOKEN = new RegExp(`^[A-Za-z0-9._~-]{${MIN_TOKEN_LENGTH},}$`);
export const ACCOUNT_NUMBER = /^\d{1,10}$/;
export const CURRENCY = /^[A-Z]{3}$/;
const DATE = /^(?!0000)\d{4}-\d{2}-\d{2}$/;

export const FIELD_RULES = {
  name: "must be 1-64 Unicode code points after trimming, with no control, format or line separator characters",
  token: `must be at least ${MIN_TOKEN_LENGTH} characters of letters, digits, '.', '_', '~' or '-' (FIO tokens are 64 characters)`,
  accountNumber: "must be the FIO account number without bank code (1-10 digits)",
  currency: "must be an ISO 4217 code such as CZK",
} as const;

type AccountField = keyof typeof FIELD_RULES;

const SINGLE_ACCOUNT_VARS: Record<AccountField, string> = {
  name: "FIO_ACCOUNT_NAME",
  token: "FIO_TOKEN",
  accountNumber: "FIO_ACCOUNT_NUMBER",
  currency: "FIO_ACCOUNT_CURRENCY",
};

const ACCOUNT_FIELDS = Object.keys(FIELD_RULES).join(", ");

const fail = (detail: string) => Effect.fail(new ConfigError({ detail }));

/** Prefix of the HTTP, OAuth and admin-listener variables core reads (FIO_MCP_HOST, ...). */
const PREFIX = "FIO_MCP_";

const isCalendarDate = (value: string): boolean => {
  if (!DATE.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
};

const RawAccount = Schema.Record(Schema.String, Schema.Unknown);

/** The account-name rule (before trimming): 1-64 code points after trimming, nothing invisible. */
export const validAccountName = (value: string): boolean => {
  if (ACCOUNT_NAME_INVISIBLE.test(value)) return false;
  const length = Array.from(value.trim()).length;
  return length >= 1 && length <= 64;
};

/** Names are unique ignoring case after trimming. */
export const accountNameKey = (name: string): string => name.trim().toLowerCase();

/** Validates one account object, describing failures by field name and rule only. */
const parseAccount = Effect.fn("config.parseAccount")(function* (raw: unknown, index: number | undefined) {
  const where = index === undefined ? undefined : `FIO_ACCOUNTS[${index}]`;
  const label = (field: AccountField) => (where ? `${where}.${field}` : SINGLE_ACCOUNT_VARS[field]);
  if (!Schema.is(RawAccount)(raw)) {
    return yield* fail(`Invalid account configuration: ${where ?? "account"} must be an object with fields ${ACCOUNT_FIELDS}`);
  }
  const problems: Array<string> = [];
  if (Object.keys(raw).some((key) => !(key in FIELD_RULES))) {
    problems.push(`${where ?? "account"} has unknown fields; allowed fields are ${ACCOUNT_FIELDS}`);
  }
  const text = (field: AccountField, pattern: RegExp, required: boolean): string | undefined => {
    const value = raw[field];
    if (value === undefined && !required) return undefined;
    if (Predicate.isString(value) && pattern.test(value)) return value;
    problems.push(`${label(field)} ${FIELD_RULES[field]}`);
    return undefined;
  };
  const rawName = raw.name;
  const name = Predicate.isString(rawName) && validAccountName(rawName) ? rawName.trim() : undefined;
  if (name === undefined) problems.push(`${label("name")} ${FIELD_RULES.name}`);
  const token = text("token", TOKEN, true);
  const accountNumber = text("accountNumber", ACCOUNT_NUMBER, false);
  const currency = text("currency", CURRENCY, false);
  if (problems.length > 0 || name === undefined || token === undefined) {
    return yield* fail(`Invalid account configuration: ${problems.join("; ")}`);
  }
  return { name, token: Redacted.make(token), accountNumber, currency } satisfies AccountConfig;
});

/** `optional`: none configured is fine (OAuth over HTTP, where the database holds the accounts). */
const loadAccounts = Effect.fn("config.loadAccounts")(function* (optional: boolean) {
  const single = yield* secretVar("FIO_TOKEN");
  const multi = yield* secretVar("FIO_ACCOUNTS");
  if (Option.isSome(single) && Option.isSome(multi)) {
    return yield* fail("Set either FIO_TOKEN or FIO_ACCOUNTS (or their _FILE variants), not both");
  }
  if (Option.isSome(multi)) {
    const parsed = yield* Effect.try({
      try: (): unknown => JSON.parse(Redacted.value(multi.value)),
      // Do not echo the value: it contains tokens.
      catch: () => new ConfigError({ detail: "FIO_ACCOUNTS is not valid JSON" }),
    });
    if (!Array.isArray(parsed) || parsed.length === 0) {
      return yield* fail("FIO_ACCOUNTS must be a non-empty JSON array of {name, token}");
    }
    const accounts = yield* Effect.forEach(parsed, (raw: unknown, index) => parseAccount(raw, index));
    const firstIndex = new Map<string, number>();
    for (const [index, account] of accounts.entries()) {
      const key = accountNameKey(account.name);
      const earlier = firstIndex.get(key);
      if (earlier !== undefined) {
        return yield* fail(
          `FIO_ACCOUNTS[${index}].name repeats the name of FIO_ACCOUNTS[${earlier}]; names must be unique ignoring case after trimming`,
        );
      }
      firstIndex.set(key, index);
    }
    return accounts;
  }
  if (Option.isNone(single)) {
    if (optional) return [];
    return yield* fail(
      "No FIO token configured: set FIO_TOKEN (or FIO_TOKEN_FILE), or FIO_ACCOUNTS (or FIO_ACCOUNTS_FILE) for several accounts",
    );
  }
  // Keep an explicitly empty value so it fails the account-name rule instead
  // of silently falling back to the default name.
  const configuredName = yield* Config.option(Config.String("FIO_ACCOUNT_NAME")).pipe(
    Effect.mapError(() => new ConfigError({ detail: "Could not read FIO_ACCOUNT_NAME" })),
  );
  const accountNumber = yield* optionalVar("FIO_ACCOUNT_NUMBER");
  const currency = yield* optionalVar("FIO_ACCOUNT_CURRENCY");
  const account = yield* parseAccount(
    {
      name: Option.getOrElse(configuredName, () => DEFAULT_ACCOUNT_NAME),
      token: Redacted.value(single.value),
      ...(Option.isSome(accountNumber) ? { accountNumber: accountNumber.value } : {}),
      ...(Option.isSome(currency) ? { currency: currency.value.toUpperCase() } : {}),
    },
    undefined,
  );
  return [account];
});

const HTTP_AUTH_REQUIRED =
  "HTTP mode requires FIO_MCP_PUBLIC_URL and FIO_MCP_ADMIN_PASSWORD_HASH_FILE (create the hash with `fio-mcp hash-password`). To run without authentication on a trusted network, set FIO_MCP_ALLOW_UNAUTHENTICATED=true";

/** Bind addresses unauthenticated mode accepts without FIO_MCP_ALLOW_UNAUTHENTICATED_ON_NETWORK. */
const LOOPBACK_BIND_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "::1", "localhost"]);

/**
 * FIO_MCP_ALLOW_UNAUTHENTICATED=true (optional, default false) starts
 * without authentication, only on a loopback FIO_MCP_HOST (127.0.0.1, ::1,
 * localhost) unless FIO_MCP_ALLOW_UNAUTHENTICATED_ON_NETWORK=true (optional,
 * default false) is also set; it cannot be combined with the OAuth
 * variables.
 */
const loadHttpAuth = Effect.fn("config.loadHttpAuth")(function* (host: string) {
  const publicUrl = yield* optionalVar("FIO_MCP_PUBLIC_URL");
  const hashFile = yield* optionalVar("FIO_MCP_ADMIN_PASSWORD_HASH_FILE");
  const allowUnauthenticated = yield* boolVar("FIO_MCP_ALLOW_UNAUTHENTICATED", false);
  const onNetwork = yield* boolVar("FIO_MCP_ALLOW_UNAUTHENTICATED_ON_NETWORK", false);
  if (allowUnauthenticated && (Option.isSome(publicUrl) || Option.isSome(hashFile))) {
    return yield* fail(
      "FIO_MCP_ALLOW_UNAUTHENTICATED=true cannot be combined with FIO_MCP_PUBLIC_URL or FIO_MCP_ADMIN_PASSWORD_HASH_FILE; unset FIO_MCP_ALLOW_UNAUTHENTICATED to use OAuth",
    );
  }
  if (Option.isNone(publicUrl) && Option.isNone(hashFile)) {
    if (!allowUnauthenticated) return yield* fail(HTTP_AUTH_REQUIRED);
    if (LOOPBACK_BIND_HOSTS.has(host)) return { kind: "unauthenticated" } satisfies HttpAuthConfig;
    if (!onNetwork) {
      return yield* fail(
        "FIO_MCP_ALLOW_UNAUTHENTICATED=true requires FIO_MCP_HOST to be a loopback address (127.0.0.1, ::1 or localhost). To serve without authentication on a network anyway, also set FIO_MCP_ALLOW_UNAUTHENTICATED_ON_NETWORK=true",
      );
    }
    return { kind: "unauthenticated", onNetwork: true } satisfies HttpAuthConfig;
  }
  const credentials = yield* loadOAuthCredentials(PREFIX, FIO_APP, HTTP_AUTH_REQUIRED);
  const dataKey = yield* loadDataKey();
  return {
    kind: "oauth",
    publicUrl: credentials.publicUrl,
    passwordHash: credentials.passwordHash,
    dataKey,
    accountSeed: yield* loadAccountSeed(),
    totpSecret: yield* loadTotpSecret(),
  } satisfies HttpAuthConfig;
});

const SEED_VARS = ["FIO_TOKEN", "FIO_TOKEN_FILE", "FIO_ACCOUNTS", "FIO_ACCOUNTS_FILE"];

/** Notes which seed variables are set; reading them waits for `load`, with this environment and file system. */
const loadAccountSeed = Effect.fn("config.loadAccountSeed")(function* () {
  let configured = false;
  for (const key of SEED_VARS) if (Option.isSome(yield* optionalVar(key))) configured = true;
  const services = yield* Effect.context<FileSystem.FileSystem>();
  return { configured, load: Effect.provideContext(loadAccounts(true), services) } satisfies AccountSeed;
});

const DATA_KEY_HELP = "create one with `openssl rand -hex 32 > fio_mcp_data_key` and keep a copy outside the database backups";

const OAUTH_DATA_KEY_REQUIRED = `HTTP mode with OAuth requires FIO_MCP_DATA_KEY_FILE, the key that encrypts the FIO tokens in the database; ${DATA_KEY_HELP}`;

/** FIO_MCP_DATA_KEY_FILE: 32 bytes as 64 hex digits or base64. Never echoes the content. Fails with `missing` when unset. */
const loadDataKey = Effect.fn("config.loadDataKey")(function* (missing: string = OAUTH_DATA_KEY_REQUIRED) {
  const key = yield* readDataKeyFile("FIO_MCP_DATA_KEY_FILE", DATA_KEY_HELP);
  if (Option.isNone(key)) return yield* fail(missing);
  return key.value;
});

const TOTP_HELP = "create one with `fio-mcp totp-init`";

/**
 * FIO_MCP_ADMIN_TOTP_SECRET_FILE (optional): a file holding the base32
 * RFC 6238 secret (SHA-1, 6 digits, 30 s) of the admin second factor.
 * When set, /login and /admin/login also need the authenticator code.
 * Lowercase, spaces and `=` padding are accepted; at least 16 bytes
 * (128 bits). Never echoes the content.
 */
const loadTotpSecret = () =>
  readTotpSecretFile("FIO_MCP_ADMIN_TOTP_SECRET_FILE", TOTP_HELP).pipe(Effect.map(Option.getOrUndefined));

const loadTransport = Effect.fn("config.loadTransport")(function* () {
  const kind = Option.getOrElse(yield* optionalVar("FIO_MCP_TRANSPORT"), () => "stdio").toLowerCase();
  if (kind === "stdio") return { kind: "stdio" } satisfies TransportConfig;
  if (kind !== "http") return yield* fail("FIO_MCP_TRANSPORT must be stdio or http");
  const { host, port } = yield* loadListenAddress(PREFIX, { host: DEFAULT_HTTP_HOST, port: DEFAULT_HTTP_PORT });
  const transport = {
    kind: "http",
    host,
    port,
    auth: yield* loadHttpAuth(host),
    allowedOrigins: yield* loadAllowedOrigins(PREFIX),
    allowedHosts: yield* loadAllowedHosts(PREFIX),
    trustedProxies: yield* loadTrustedProxies(PREFIX),
    adminAllowedNetworks: yield* loadAdminAllowedNetworks(PREFIX),
    adminListener: yield* loadAdminListener(PREFIX, port),
  } satisfies TransportConfig;
  if (transport.adminListener !== undefined && transport.auth.kind !== "oauth") {
    return yield* fail("FIO_MCP_ADMIN_PORT needs OAuth (FIO_MCP_PUBLIC_URL); without authentication there is no admin UI");
  }
  return transport;
});

const CACHE_DATA_KEY_REQUIRED = `FIO_CACHE_ENCRYPT is on but FIO_MCP_DATA_KEY_FILE is not set; the cache is encrypted with that key; ${DATA_KEY_HELP}`;

/**
 * FIO_CACHE_ENCRYPT and the key it uses: with OAuth the data key loaded for
 * the FIO tokens; otherwise FIO_MCP_DATA_KEY_FILE, required when encryption
 * is on and read whenever it is set (it opens rows sealed earlier when
 * encryption has been turned off).
 */
const loadCacheEncryption = Effect.fn("config.loadCacheEncryption")(function* (transport: TransportConfig) {
  const encrypt = yield* boolVar("FIO_CACHE_ENCRYPT", false);
  if (transport.kind === "http" && transport.auth.kind === "oauth") return { encrypt, dataKey: transport.auth.dataKey };
  const keyFileSet = Option.isSome(yield* optionalVar("FIO_MCP_DATA_KEY_FILE"));
  return { encrypt, dataKey: encrypt || keyFileSet ? yield* loadDataKey(CACHE_DATA_KEY_REQUIRED) : undefined };
});

const loadCache = Effect.fn("config.loadCache")(function* (transport: TransportConfig) {
  const enabled = yield* boolVar("FIO_CACHE_ENABLED", true);
  const explicitPath = yield* optionalVar("FIO_DB_PATH");
  const xdg = yield* optionalVar("XDG_DATA_HOME");
  const home = yield* optionalVar("HOME");
  const dataHome = Option.isSome(xdg) ? Option.some(xdg.value) : Option.map(home, (h) => `${h}/.local/share`);
  const dbPath = Option.isSome(explicitPath)
    ? explicitPath
    : Option.map(dataHome, (dir) => `${dir}/fio-mcp/fio.sqlite`);
  if (enabled && Option.isNone(dbPath)) {
    return yield* fail("FIO_DB_PATH is not set and neither XDG_DATA_HOME nor HOME is, so the cache has no location");
  }
  const backfillFrom = Option.getOrElse(yield* optionalVar("FIO_BACKFILL_FROM"), () => DEFAULT_BACKFILL_FROM);
  if (!isCalendarDate(backfillFrom)) return yield* fail("FIO_BACKFILL_FROM must be a date YYYY-MM-DD");
  const syncIntervalMinutes = yield* intVar("FIO_SYNC_INTERVAL_MINUTES", 0, 0);
  if (syncIntervalMinutes !== 0 && syncIntervalMinutes < MIN_SYNC_INTERVAL_MINUTES) {
    return yield* fail(`FIO_SYNC_INTERVAL_MINUTES must be 0 (off) or at least ${MIN_SYNC_INTERVAL_MINUTES}`);
  }
  return {
    enabled,
    dbPath: Option.getOrElse(dbPath, () => ""),
    syncOnStartup: yield* boolVar("FIO_SYNC_ON_STARTUP", true),
    syncIntervalMinutes,
    backfillFrom,
    overlapDays: yield* intVar("FIO_SYNC_OVERLAP_DAYS", DEFAULT_OVERLAP_DAYS, 1),
    maxAgeMinutes: yield* intVar("FIO_CACHE_MAX_AGE_MINUTES", DEFAULT_CACHE_MAX_AGE_MINUTES, 0),
    ...(yield* loadCacheEncryption(transport)),
  } satisfies CacheConfig;
});

const loadMarkerTools = Effect.fn("config.loadMarkerTools")(function* () {
  const value = Option.getOrElse(yield* optionalVar("FIO_MCP_MARKER_TOOLS"), () => "enabled").toLowerCase();
  if (value !== "enabled" && value !== "disabled") return yield* fail("FIO_MCP_MARKER_TOOLS must be enabled or disabled");
  return value satisfies MarkerTools;
});

/**
 * FIO_API_BASE_URL (optional, default DEFAULT_BASE_URL): an https URL on
 * fio.cz or a subdomain, without credentials, query or fragment; every FIO
 * token is sent under it. FIO_API_ALLOW_TEST_BASE_URL=true (optional,
 * default false; tests only) also accepts http on 127.0.0.1, [::1] and
 * localhost, and logs a warning.
 */
const loadBaseUrl = Effect.fn("config.loadBaseUrl")(function* () {
  const raw = yield* optionalVar("FIO_API_BASE_URL");
  const allowTest = yield* boolVar("FIO_API_ALLOW_TEST_BASE_URL", false);
  if (allowTest) {
    yield* Effect.logWarning(
      "FIO_API_ALLOW_TEST_BASE_URL=true: FIO_API_BASE_URL may name an http test server on a loopback address. Never set this in production.",
    );
  }
  const parsed = parseFioBaseUrl(Option.getOrElse(raw, () => DEFAULT_BASE_URL), allowTest);
  if (parsed === undefined) return yield* fail("FIO_API_BASE_URL must be an https URL on fio.cz");
  return parsed;
});

/** Reads and validates the whole configuration. */
export const loadConfig = Effect.fn("config.load")(function* () {
  const transport = yield* loadTransport();
  const accounts = transport.kind === "http" && transport.auth.kind === "oauth" ? [] : yield* loadAccounts(false);
  const baseUrl = yield* loadBaseUrl();
  const cache = yield* loadCache(transport);
  if (transport.kind === "http" && transport.auth.kind === "oauth" && cache.dbPath === "") {
    return yield* fail(
      "FIO_DB_PATH is not set and neither XDG_DATA_HOME nor HOME is, so the OAuth clients and tokens have no location",
    );
  }
  const rateLimitIntervalMs = yield* intVar(
    "FIO_RATE_LIMIT_INTERVAL_MS",
    DEFAULT_RATE_LIMIT_INTERVAL_MS,
    MIN_RATE_LIMIT_INTERVAL_MS,
    " (FIO allows one request per token every 30 s)",
  );
  const config: AppConfigShape = {
    accounts,
    secrets: accounts.map((a) => a.token),
    baseUrl,
    rateLimitIntervalMs,
    maxWaitMs: yield* intVar("FIO_MAX_WAIT_MS", rateLimitIntervalMs, 0),
    requestTimeoutMs: yield* intVar("FIO_REQUEST_TIMEOUT_MS", DEFAULT_REQUEST_TIMEOUT_MS, 1),
    maxResponseBytes: MAX_RESPONSE_BYTES,
    transport,
    cache,
    markerTools: yield* loadMarkerTools(),
  };
  return config;
});

export class AppConfig extends Context.Service<AppConfig, AppConfigShape>()("fio-mcp/AppConfig") {
  /** Reads the environment (and `_FILE` secrets) through the current ConfigProvider. */
  static readonly Default = Layer.effect(AppConfig, loadConfig());

  static readonly Live = AppConfig.Default.pipe(Layer.provide(NodeFileSystem.layer));
}
