import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { type Account, Accounts } from "../src/accounts.js";
import { submitProbe, validProbeTarget } from "../src/admin/payment-probe.js";
import { SERVER_MIGRATIONS } from "../src/cache/db.js";
import { type AppConfigShape, MAX_RESPONSE_BYTES } from "../src/config.js";
import { FioApi } from "../src/fio-api.js";
import { PaymentControls } from "../src/payment-controls.js";
import { PaymentLedger } from "../src/payment-ledger.js";
import type { Payer } from "../src/payments.js";
import { RateLimiter } from "../src/rate-limiter.js";
import { RedactorDefault } from "../src/redaction.js";
import { IMPORT_ERROR_XML, IMPORT_OK_XML, IMPORT_PERMISSION_XML } from "./fixtures.js";
import { seededConfig } from "./support/config.js";
import { memoryDatabase } from "./support/database.js";
import { FioHttp, html, text } from "./support/fio-http.js";

const TOKEN = "Pr0beToKeNxYzAbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcdefghijklmnop";
const BASE_URL = "https://fio.test/v1/rest";
const PAYER_ACCOUNT = "2400222222";
const PAYER: Payer = { accountNumber: PAYER_ACCOUNT, currency: "CZK" };
const RECIPIENT = "2800333333/2010";

const config = (): AppConfigShape => ({
  accounts: [{ name: "main", token: Redacted.make(TOKEN), accountNumber: PAYER_ACCOUNT, currency: "CZK" }],
  secrets: [Redacted.make(TOKEN)],
  baseUrl: BASE_URL,
  rateLimitIntervalMs: 0,
  maxWaitMs: 100_000,
  requestTimeoutMs: 20_000,
  maxResponseBytes: MAX_RESPONSE_BYTES,
  transport: { kind: "stdio" },
  cache: {
    enabled: false,
    dbPath: ":memory:",
    syncOnStartup: false,
    syncIntervalMinutes: 0,
    backfillFrom: "2000-01-01",
    overlapDays: 10,
    maxAgeMinutes: 60,
    encrypt: false,
    dataKey: undefined,
  },
});

const testLayer = () =>
  PaymentControls.Default.pipe(
    Layer.provideMerge(PaymentLedger.Default),
    Layer.provideMerge(FioApi.Default),
    Layer.provideMerge(
      Layer.mergeAll(
        FioHttp.layer({ tokens: [TOKEN], baseUrl: BASE_URL }),
        Accounts.Default,
        RateLimiter.Default,
        RedactorDefault,
        memoryDatabase(SERVER_MIGRATIONS),
      ),
    ),
    Layer.provideMerge(seededConfig(config())),
  );

const resolveAccount = Effect.flatMap(Effect.service(Accounts), (accounts) => accounts.resolve("main"));

let keySeq = 0;
const freshKey = () => `probe_${String(++keySeq).padStart(12, "0")}`;

const probe = (
  options: { readonly payer?: Payer; readonly recipient?: string; readonly account?: Account; readonly key?: string } = {},
) =>
  Effect.gen(function* () {
    const controls = yield* PaymentControls;
    const account = options.account ?? (yield* resolveAccount);
    return yield* submitProbe(
      controls,
      account,
      options.payer ?? PAYER,
      options.recipient ?? RECIPIENT,
      options.key ?? freshKey(),
    );
  });

const uploads = Effect.map(FioHttp.requests, (requests) => requests.filter((request) => request.path === "/import/"));

const auditRows = (grantId = "admin-token-probe") =>
  Effect.flatMap(Effect.service(PaymentLedger), (ledger) => ledger.list({ grantId, limit: 100 }));

describe("validProbeTarget", () => {
  it("accepts a plain CZ account with a four-digit bank code", () => {
    assert.isTrue(validProbeTarget("2800333333/2010"));
  });

  it("accepts a prefixed CZ account", () => {
    assert.isTrue(validProbeTarget("2212-2000000699/0300"));
  });

  it("rejects anything that is not [prefix-]number/bankCode", () => {
    assert.isFalse(validProbeTarget("not an account"));
    assert.isFalse(validProbeTarget("2800333333"));
    assert.isFalse(validProbeTarget("CZ7920100000002400222222"));
    assert.isFalse(validProbeTarget("2800333333/20"));
    assert.isFalse(validProbeTarget("2800333333-2010"));
  });

  it("rejects a zero-only number (also when prefixed)", () => {
    assert.isFalse(validProbeTarget("0000000000/2010"));
    assert.isFalse(validProbeTarget("0-0000000000/2010"));
  });

  it("rejects the 0000 bank code", () => {
    assert.isFalse(validProbeTarget("2800333333/0000"));
  });
});

describe("submitProbe preconditions", () => {
  it.effect("skips a non-CZK payer without touching FIO", () =>
    Effect.gen(function* () {
      const result = yield* probe({ payer: { accountNumber: PAYER_ACCOUNT, currency: "EUR" } });
      assert.strictEqual(result, "skipped");
      assert.lengthOf(yield* uploads, 0);
      assert.lengthOf(yield* auditRows(), 0);
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("skips a payer whose currency is unknown", () =>
    Effect.gen(function* () {
      const result = yield* probe({ payer: { accountNumber: PAYER_ACCOUNT } });
      assert.strictEqual(result, "skipped");
      assert.lengthOf(yield* uploads, 0);
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("skips a payer account that is not 1-10 digits", () =>
    Effect.gen(function* () {
      const result = yield* probe({ payer: { accountNumber: "CZ79 2010 0000 0024 0022 2222", currency: "CZK" } });
      assert.strictEqual(result, "skipped");
      assert.lengthOf(yield* uploads, 0);
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("skips a malformed recipient", () =>
    Effect.gen(function* () {
      for (const bad of ["2800333333", "2800333333/2010/2010", "x/2010"]) {
        assert.strictEqual(yield* probe({ recipient: bad }), "skipped");
      }
      assert.lengthOf(yield* uploads, 0);
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("skips a zero-only number or 0000 bank code", () =>
    Effect.gen(function* () {
      assert.strictEqual(yield* probe({ recipient: "0000000000/2010" }), "skipped");
      assert.strictEqual(yield* probe({ recipient: "2800333333/0000" }), "skipped");
      assert.lengthOf(yield* uploads, 0);
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("skips a self-payment at Fio even with leading zeroes on either side", () =>
    Effect.gen(function* () {
      const payer = { accountNumber: "0001234567", currency: "CZK" } as const;
      assert.strictEqual(yield* probe({ recipient: "2400222222/2010" }), "skipped");
      assert.strictEqual(yield* probe({ recipient: "000-2400222222/2010" }), "skipped");
      assert.strictEqual(yield* probe({ payer, recipient: "1234567/2010" }), "skipped");
      assert.lengthOf(yield* uploads, 0);
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("treats an all-zero prefix on the recipient as no prefix for self-check", () =>
    Effect.gen(function* () {
      assert.strictEqual(yield* probe({ recipient: "000-2400222222/2010" }), "skipped");
      assert.lengthOf(yield* uploads, 0);
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("does not self-check against another bank: same digits at bankCode 0300 go through", () =>
    Effect.gen(function* () {
      yield* FioHttp.enqueue(text(IMPORT_OK_XML));
      assert.strictEqual(yield* probe({ recipient: `${PAYER_ACCOUNT}/0300` }), "accepted");
      assert.lengthOf(yield* uploads, 1);
    }).pipe(Effect.provide(testLayer())),
  );
});

describe("submitProbe outcomes", () => {
  it.effect("an accepted upload is the accepted outcome; the probe order is domestic 0.01 CZK with a DECLINE message", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-03-04T08:00:00Z"));
      yield* FioHttp.enqueue(text(IMPORT_OK_XML));
      const result = yield* probe();
      assert.strictEqual(result, "accepted");
      const [upload] = yield* uploads;
      assert.isDefined(upload);
      const xml = upload?.files.find((file) => file.field === "file" || file.filename.endsWith(".xml"))?.text ?? "";
      assert.include(xml, "<DomesticTransaction>");
      assert.include(xml, "<amount>0.01</amount>");
      assert.include(xml, "<currency>CZK</currency>");
      assert.include(xml, "<accountTo>2800333333</accountTo>");
      assert.include(xml, "<bankCode>2010</bankCode>");
      assert.include(xml, "<date>2026-03-04</date>");
      assert.include(xml, "DECLINE this admin token probe");
      assert.notInclude(xml, TOKEN);
      const [row] = yield* auditRows();
      assert.strictEqual(row?.grantId, "admin-token-probe");
      assert.strictEqual(row?.outcome, "accepted");
      const sql = yield* SqlClient.SqlClient;
      const raw = yield* sql`SELECT * FROM payment_audit`;
      assert.notInclude(JSON.stringify(raw), TOKEN);
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("HTTP 401 is a definite denied outcome", () =>
    Effect.gen(function* () {
      yield* FioHttp.enqueue(html(401, "denied"));
      assert.strictEqual(yield* probe(), "denied");
      const [row] = yield* auditRows();
      assert.strictEqual(row?.outcome, "rejected");
      assert.strictEqual(row?.fioErrorCode, "PermissionDenied");
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("HTTP 403 is a definite denied outcome", () =>
    Effect.gen(function* () {
      yield* FioHttp.enqueue(html(403, "denied"));
      assert.strictEqual(yield* probe(), "denied");
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("a parsed missing-permission response is a denied outcome", () =>
    Effect.gen(function* () {
      yield* FioHttp.enqueue(text(IMPORT_PERMISSION_XML));
      assert.strictEqual(yield* probe(), "denied");
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("HTTP 500 is an unknown outcome and does not retry", () =>
    Effect.gen(function* () {
      yield* FioHttp.enqueue(html(500, "<html>Server error</html>"));
      assert.strictEqual(yield* probe(), "unknown");
      assert.lengthOf(yield* uploads, 1);
      const [row] = yield* auditRows();
      assert.strictEqual(row?.outcome, "unknown");
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("a transport failure is unknown and does not retry", () =>
    Effect.gen(function* () {
      yield* FioHttp.enqueue({ transportError: "socket hang up" });
      assert.strictEqual(yield* probe(), "unknown");
      assert.lengthOf(yield* uploads, 1);
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("HTTP 404 (bad request to FIO) is a non-denied rejection", () =>
    Effect.gen(function* () {
      yield* FioHttp.enqueue(html(404, "nope"));
      assert.strictEqual(yield* probe(), "rejected");
      const [row] = yield* auditRows();
      assert.strictEqual(row?.outcome, "rejected");
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("a parsed error response (FIO XML with status=error) is a non-denied rejection", () =>
    Effect.gen(function* () {
      yield* FioHttp.enqueue(text(IMPORT_ERROR_XML));
      assert.strictEqual(yield* probe(), "rejected");
      const [row] = yield* auditRows();
      assert.strictEqual(row?.outcome, "rejected");
    }).pipe(Effect.provide(testLayer())),
  );
});

describe("submitProbe idempotency", () => {
  it.effect("subject 'admin-token-probe' labels the audit row and keys the grant lock", () =>
    Effect.gen(function* () {
      yield* FioHttp.enqueue(text(IMPORT_OK_XML));
      yield* probe({ key: "probe_key_A" });
      const rows = yield* auditRows();
      assert.lengthOf(rows, 1);
      assert.strictEqual(rows[0]?.grantId, "admin-token-probe");
      assert.strictEqual(rows[0]?.idempotencyKey, "probe_key_A");
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("a repeat with the same key does not re-upload", () =>
    Effect.gen(function* () {
      yield* FioHttp.enqueue(text(IMPORT_OK_XML));
      const key = "probe_key_B";
      yield* TestClock.setTime(Date.parse("2026-03-04T08:00:00Z"));
      assert.strictEqual(yield* probe({ key }), "accepted");
      // Freeze the clock so the second attempt's XML (its date field) matches the first.
      assert.strictEqual(yield* probe({ key }), "accepted");
      assert.lengthOf(yield* uploads, 1);
      assert.lengthOf(yield* auditRows(), 1);
    }).pipe(Effect.provide(testLayer())),
  );
});
