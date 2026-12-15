import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import type { SqliteClient } from "@effect/sql-sqlite-node";
import { type Migrations, runMigrations } from "@mcps/core/migrations.js";
import { OAUTH_MIGRATIONS } from "@mcps/core/oauth/store.js";
import { sqliteDatabase } from "@mcps/core/sqlite.js";
import { Effect, FileSystem, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { ACCOUNT_MIGRATIONS } from "../account-migrations.js";
import { AppConfig } from "../config.js";
import { CacheError, InvalidInput } from "../errors.js";
import { PAYMENT_MIGRATIONS } from "../payment-ledger.js";
import { WEBHOOK_MIGRATIONS } from "../webhooks/store.js";

/**
 * The server's SQLite file (FIO_DB_PATH). It holds the transaction cache,
 * the OAuth state (clients, grants, token hashes), and in HTTP mode the
 * encrypted FIO accounts and server settings, so the layer does not
 * depend on cache.enabled. One connection per process (the
 * HTTP transport serves several MCP sessions from it). The file is
 * private to the user: the directory is created 0700 and the file 0600
 * before SQLite opens it, and SQLite gives its WAL and SHM files the
 * database file's mode. Temporary data stays in memory so the database
 * directory is the only path that must be writable.
 */

/** Logs the cause (the logger redacts) and replaces it with a value-free CacheError. */
export const cacheFailure =
  (operation: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, CacheError, R> =>
    Effect.catch(effect, (cause) =>
      Effect.logError(`cache: failed to ${operation}`, cause).pipe(
        Effect.andThen(Effect.fail(new CacheError({ operation }))),
      ),
    );

/** A migration: an Effect keyed `<id>_<name>`, run once in id order. */
export type { Migrations };

/**
 * Cache migrations. Other modules contribute their own record, merged as
 * `{ ...CACHE_MIGRATIONS, ...others }`. Ids form ONE increasing sequence
 * across all modules: the migrator skips every id at or below the latest
 * applied one, so a new migration from any module takes the next id after
 * the highest existing id (never a reserved lower range).
 */
export const CACHE_MIGRATIONS: Migrations = {
  "0001_create_cache": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      CREATE TABLE accounts (
        account_key TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        bank_id TEXT NOT NULL,
        iban TEXT,
        bic TEXT,
        currency TEXT,
        balance REAL,
        balance_date TEXT,
        updated_at INTEGER NOT NULL
      )
    `;
    yield* sql`
      CREATE TABLE bindings (
        token_fingerprint TEXT PRIMARY KEY,
        account_key TEXT NOT NULL,
        account_name TEXT NOT NULL,
        verified_at INTEGER NOT NULL
      )
    `;
    yield* sql`
      CREATE TABLE transactions (
        account_key TEXT NOT NULL,
        movement_id INTEGER NOT NULL,
        date TEXT NOT NULL,
        amount REAL,
        currency TEXT,
        counterparty_account TEXT,
        counterparty_bank_code TEXT,
        counterparty_bank_name TEXT,
        counterparty_name TEXT,
        counterparty_bic TEXT,
        constant_symbol TEXT,
        variable_symbol TEXT,
        specific_symbol TEXT,
        user_identification TEXT,
        message TEXT,
        type TEXT,
        executed_by TEXT,
        details TEXT,
        comment TEXT,
        instruction_id INTEGER,
        payer_reference TEXT,
        raw_json TEXT NOT NULL,
        first_seen_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (account_key, movement_id)
      )
    `;
    yield* sql`CREATE INDEX transactions_by_date ON transactions (account_key, date)`;
    yield* sql`CREATE INDEX transactions_by_counterparty ON transactions (account_key, counterparty_account)`;
    yield* sql`
      CREATE TABLE coverage_days (
        account_key TEXT NOT NULL,
        day TEXT NOT NULL,
        fetched_at INTEGER NOT NULL,
        PRIMARY KEY (account_key, day)
      ) WITHOUT ROWID
    `;
    yield* sql`
      CREATE TABLE sync_state (
        token_fingerprint TEXT PRIMARY KEY,
        account_key TEXT,
        mode TEXT,
        pending_json TEXT NOT NULL DEFAULT '[]',
        blocked_json TEXT NOT NULL DEFAULT '[]',
        failed_days_json TEXT NOT NULL DEFAULT '[]',
        history_limited INTEGER NOT NULL DEFAULT 0,
        history_limited_since INTEGER,
        backfill_target TEXT,
        last_success_at INTEGER,
        last_attempt_at INTEGER,
        last_error TEXT,
        rows_written INTEGER NOT NULL DEFAULT 0
      )
    `;
  }),
  // Legacy pending ranges do not identify which ranges were explicitly refreshed, so resume all as upserts.
  "0003_pending_range_replace": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      UPDATE sync_state SET pending_json = (
        SELECT json_group_array(json_set(value, '$.replace', json('false')))
        FROM (SELECT value FROM json_each(sync_state.pending_json) ORDER BY key)
      )
    `;
  }),
  // FIO_CACHE_ENCRYPT: whether a row's free-text and identifying values are sealed (src/cache/encryption.ts).
  "0011_cache_sealed_rows": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ALTER TABLE transactions ADD COLUMN sealed INTEGER NOT NULL DEFAULT 0 CHECK (sealed IN (0, 1))`;
    yield* sql`ALTER TABLE accounts ADD COLUMN sealed INTEGER NOT NULL DEFAULT 0 CHECK (sealed IN (0, 1))`;
    // Answers "does this account have sealed rows?" without a scan while encryption is off (and the index is empty).
    yield* sql`CREATE INDEX transactions_sealed ON transactions (account_key) WHERE sealed = 1`;
    // A row while plaintext from before sealing may remain in free pages or the write-ahead log.
    yield* sql`CREATE TABLE cache_plaintext_remnants (pending INTEGER PRIMARY KEY CHECK (pending = 1))`;
  }),
};

const MIGRATIONS_TABLE = "fio_mcp_migrations";

/** Runs pending migrations; a no-op on an up-to-date database. */
export const migrate = (migrations: Migrations = CACHE_MIGRATIONS) =>
  runMigrations({ table: MIGRATIONS_TABLE, migrations }).pipe(cacheFailure("migrate the database"));

/**
 * SqlClient (and SqliteClient) for `filename`, migrated. ":memory:" skips the
 * file preparation; tests use it.
 */
const layer = (
  filename: string,
  migrations: Migrations = CACHE_MIGRATIONS,
): Layer.Layer<SqlClient.SqlClient | SqliteClient.SqliteClient, CacheError, FileSystem.FileSystem> =>
  sqliteDatabase({ filename, table: MIGRATIONS_TABLE, migrations, onFailure: cacheFailure });

/** Every module's migrations, in one id sequence. */
export const SERVER_MIGRATIONS: Migrations = {
  ...CACHE_MIGRATIONS,
  ...OAUTH_MIGRATIONS,
  ...ACCOUNT_MIGRATIONS,
  "0008_grant_payment_settings": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ALTER TABLE oauth_grants ADD COLUMN payment_limits_json TEXT`;
    yield* sql`ALTER TABLE oauth_grants ADD COLUMN payee_allowlist_json TEXT`;
  }),
  ...PAYMENT_MIGRATIONS,
  ...WEBHOOK_MIGRATIONS,
};

/**
 * The server's database (`SqlClient`). Not a `Context.Service`: `SqlClient`
 * is the capability, and this is its only adapter.
 */
export const Database = {
  layer,
  /**
   * The database at `AppConfig.cache.dbPath` (FIO_DB_PATH) with all
   * migrations. Every user provides this same value, so one build (one
   * connection) is shared: layers are memoized by reference.
   */
  Live: Layer.unwrap(
    Effect.gen(function* () {
      const config = yield* AppConfig;
      if (config.cache.dbPath === "") {
        return yield* new CacheError({ operation: "locate the database (set FIO_DB_PATH)" });
      }
      return layer(config.cache.dbPath, SERVER_MIGRATIONS);
    }),
  ).pipe(Layer.provide(NodeFileSystem.layer), Layer.provide(AppConfig.Live)),
};

/**
 * Writes a consistent copy of the live database to `destination` with
 * `VACUUM INTO` (safe while the server writes through WAL). The destination
 * must not exist; it is created 0600.
 */
export const backupDatabase = Effect.fn("Cache.backup")(function* (destination: string) {
  const fs = yield* FileSystem.FileSystem;
  const sql = yield* SqlClient.SqlClient;
  const exists = yield* fs.exists(destination).pipe(cacheFailure("check the backup destination"));
  if (exists) return yield* new InvalidInput({ detail: `Backup destination ${destination} already exists.` });
  yield* fs.writeFileString(destination, "", { flag: "wx", mode: 0o600 }).pipe(cacheFailure("create the backup file"));
  yield* sql`VACUUM INTO ${destination}`.pipe(cacheFailure("write the backup"));
  yield* fs.chmod(destination, 0o600).pipe(cacheFailure("restrict the backup file"));
  const info = yield* fs.stat(destination).pipe(cacheFailure("read the backup file"));
  return { destination, bytes: Number(info.size) };
});
