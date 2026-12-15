import { Effect, Option, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { type NormalizedStatement, normalizeTransaction, parseStatementJson, type Transaction } from "../src/statement.js";
import {
  type Filter,
  FilterSchema,
  matches,
  payload as serializePayload,
  statementBalances,
  testPayload,
  validFilter,
  type WebhookPayload,
} from "../src/webhooks/model.js";
import { STATEMENT_JSON } from "./fixtures.js";
import { STATEMENT } from "./support/fio-api.js";

function makeTx(overrides: Partial<Transaction> = {}): Transaction {
  return {
    ...normalizeTransaction({}),
    id: 1001,
    date: "2026-07-01",
    amount: 250.5,
    currency: "CZK",
    counterpartyAccount: "2900233333",
    counterpartyName: "Pavel, Novák",
    counterpartyBankCode: "2010",
    constantSymbol: "0558",
    variableSymbol: "000123",
    specificSymbol: "0099",
    userIdentification: "User Note Only",
    messageForRecipient: "Invoice #42 (June)",
    type: "Příjem převodem uvnitř banky",
    comment: "Internal memo [ok]",
    ...overrides,
  };
}

function makeStatement(
  transactions: Transaction[],
  infoOverrides: Partial<NormalizedStatement["info"]> = {},
): NormalizedStatement {
  return {
    info: {
      ...STATEMENT.info,
      currency: "CZK",
      openingBalance: 1000,
      closingBalance: 1000,
      ...infoOverrides,
    },
    transactionCount: transactions.length,
    transactions,
  };
}

function parsePayload(raw: string): WebhookPayload {
  return JSON.parse(raw) as WebhookPayload;
}

describe("FilterSchema and validFilter", () => {
  const decode = Schema.decodeUnknownOption(FilterSchema);

  it("accepts an empty filter and a full valid filter", () => {
    const full: Filter = {
      direction: "credit",
      minAmount: 0,
      maxAmount: 5000.25,
      currency: "CZK",
      counterpartyAccount: "2900233333/2010",
      counterpartyBankCode: "2010",
      counterpartyNameContains: "novák",
      messageContains: "invoice",
      variableSymbol: "000123",
      constantSymbol: "0558",
      specificSymbol: "0099",
      type: "Příjem převodem uvnitř banky",
    };

    expect(validFilter({})).toBe(true);
    expect(validFilter(full)).toBe(true);
    expect(Option.isSome(decode({}))).toBe(true);
    expect(Option.isSome(decode(full))).toBe(true);
    expect(validFilter({ minAmount: 10, maxAmount: 10 })).toBe(true);
    expect(validFilter({ direction: undefined, minAmount: 5 })).toBe(true);
    expect(validFilter({ currency: "eur" })).toBe(true);

    const jsonCodec = Schema.fromJsonString(FilterSchema);
    const encoded = Schema.encodeSync(jsonCodec)(full);
    expect(Schema.decodeSync(jsonCodec)(encoded)).toEqual(full);
  });

  it("rejects invalid filter values, ranges, types, and unknown keys", () => {
    const invalidInputs: ReadonlyArray<unknown> = [
      null,
      undefined,
      "credit",
      42,
      [],
      new Date(),
      { unknownKey: "x" },
      { direction: "credit", extra: undefined },
      { direction: "in" },
      { direction: "out" },
      { direction: "" },
      { minAmount: -0.01 },
      { maxAmount: -1 },
      { minAmount: Number.NaN },
      { maxAmount: Number.POSITIVE_INFINITY },
      { minAmount: Number.NEGATIVE_INFINITY },
      { minAmount: 100, maxAmount: 99.99 },
      { minAmount: null },
      { currency: "" },
      { currency: "   " },
      { currency: "CZ" },
      { currency: "CZKK" },
      { currency: "123" },
      { counterpartyAccount: "" },
      { counterpartyAccount: "   " },
      { counterpartyBankCode: "" },
      { counterpartyNameContains: "" },
      { counterpartyNameContains: "\t\n" },
      { messageContains: "" },
      { messageContains: "   " },
      { variableSymbol: "" },
      { constantSymbol: "" },
      { specificSymbol: "" },
      { type: "" },
      { variableSymbol: 123 },
      { currency: null },
    ];

    for (const candidate of invalidInputs) {
      expect(validFilter(candidate), JSON.stringify(candidate)).toBe(false);
    }

    expect(Option.isNone(decode({ minAmount: 20, maxAmount: 10 }))).toBe(true);
    expect(Option.isNone(decode({ minAmount: -1 }))).toBe(true);
    expect(Option.isNone(decode({ direction: "in" }))).toBe(true);
    expect(Option.isNone(decode({ currency: "US" }))).toBe(true);
    expect(Option.isNone(decode({ messageContains: "   " }))).toBe(true);
  });
});

describe("matches", () => {
  it("matches every transaction for an empty filter and fails closed for invalid filters", () => {
    const emptyTx = normalizeTransaction({});
    expect(matches({}, makeTx())).toBe(true);
    expect(matches({}, emptyTx)).toBe(true);
    expect(matches({ minAmount: 50, maxAmount: 10 }, makeTx({ amount: 25 }))).toBe(false);
    expect(matches({ minAmount: -5 }, makeTx({ amount: 25 }))).toBe(false);
  });

  it("evaluates direction for credit, debit, zero, and null amounts", () => {
    expect(matches({ direction: "credit" }, makeTx({ amount: 0.01 }))).toBe(true);
    expect(matches({ direction: "credit" }, makeTx({ amount: -0.01 }))).toBe(false);
    expect(matches({ direction: "credit" }, makeTx({ amount: 0 }))).toBe(false);
    expect(matches({ direction: "credit" }, makeTx({ amount: null }))).toBe(false);

    expect(matches({ direction: "debit" }, makeTx({ amount: -0.01 }))).toBe(true);
    expect(matches({ direction: "debit" }, makeTx({ amount: 0.01 }))).toBe(false);
    expect(matches({ direction: "debit" }, makeTx({ amount: 0 }))).toBe(false);
    expect(matches({ direction: "debit" }, makeTx({ amount: null }))).toBe(false);
  });

  it("compares minAmount and maxAmount against inclusive amount magnitudes", () => {
    const debit = makeTx({ amount: -100 });
    const credit = makeTx({ amount: 100 });

    expect(matches({ minAmount: 100, maxAmount: 100 }, debit)).toBe(true);
    expect(matches({ minAmount: 100, maxAmount: 100 }, credit)).toBe(true);
    expect(matches({ minAmount: 100.01 }, debit)).toBe(false);
    expect(matches({ maxAmount: 99.99 }, debit)).toBe(false);
    expect(matches({ minAmount: 0, maxAmount: 0 }, makeTx({ amount: 0 }))).toBe(true);
    expect(matches({ minAmount: 0 }, makeTx({ amount: null }))).toBe(false);
  });

  it("matches currency case-insensitively and exact account, bank code, symbols, and type", () => {
    const tx = makeTx();

    expect(matches({ currency: "CZK" }, tx)).toBe(true);
    expect(matches({ currency: "czk" }, tx)).toBe(true);
    expect(matches({ currency: "EUR" }, tx)).toBe(false);
    expect(matches({ currency: "CZK" }, makeTx({ currency: null }))).toBe(false);

    expect(matches({ counterpartyAccount: "2900233333" }, tx)).toBe(true);
    expect(matches({ counterpartyAccount: "2900233333/2010" }, tx)).toBe(true);
    expect(matches({ counterpartyAccount: "2900233333/0100" }, tx)).toBe(false);
    expect(
      matches(
        { counterpartyAccount: "2900233333/null" },
        makeTx({ counterpartyAccount: "2900233333", counterpartyBankCode: null }),
      ),
    ).toBe(false);
    expect(matches({ counterpartyAccount: "2900233333" }, makeTx({ counterpartyAccount: null }))).toBe(false);

    expect(matches({ counterpartyBankCode: "2010" }, tx)).toBe(true);
    expect(matches({ counterpartyBankCode: "0100" }, tx)).toBe(false);

    expect(matches({ variableSymbol: "000123" }, tx)).toBe(true);
    expect(matches({ variableSymbol: "123" }, tx)).toBe(false);
    expect(matches({ constantSymbol: "0558" }, tx)).toBe(true);
    expect(matches({ constantSymbol: "558" }, tx)).toBe(false);
    expect(matches({ specificSymbol: "0099" }, tx)).toBe(true);
    expect(matches({ specificSymbol: "99" }, tx)).toBe(false);

    expect(matches({ type: "Příjem převodem uvnitř banky" }, tx)).toBe(true);
    expect(matches({ type: "Příjem" }, tx)).toBe(false);
  });

  it("performs case-insensitive literal substring checks without regex semantics", () => {
    const tx = makeTx({
      counterpartyName: "Pavel, Novák [s.r.o.]",
      messageForRecipient: "Invoice #42 (June)",
      comment: "Card purchase at Cafe.*",
      userIdentification: "OnlyInUserId",
    });

    expect(matches({ counterpartyNameContains: "novák" }, tx)).toBe(true);
    expect(matches({ counterpartyNameContains: "[s.r.o.]" }, tx)).toBe(true);
    expect(matches({ counterpartyNameContains: "Pavel.*" }, tx)).toBe(false);
    expect(matches({ counterpartyNameContains: "novák" }, makeTx({ counterpartyName: null }))).toBe(false);

    expect(matches({ messageContains: "(june)" }, tx)).toBe(true);
    expect(matches({ messageContains: "cafe.*" }, tx)).toBe(true);
    expect(matches({ messageContains: "Invoice.*" }, tx)).toBe(false);
    expect(matches({ messageContains: "OnlyInUserId" }, tx)).toBe(false);
    expect(
      matches(
        { messageContains: "anything" },
        makeTx({ messageForRecipient: null, comment: null, userIdentification: "anything" }),
      ),
    ).toBe(false);
  });

  it("combines multiple filter fields with AND", () => {
    const tx = makeTx({ amount: -450, currency: "EUR", variableSymbol: "202601", counterpartyBankCode: "0800" });
    const matching: Filter = {
      direction: "debit",
      minAmount: 400,
      maxAmount: 500,
      currency: "EUR",
      variableSymbol: "202601",
      counterpartyBankCode: "0800",
    };

    expect(matches(matching, tx)).toBe(true);
    expect(matches({ ...matching, direction: "credit" }, tx)).toBe(false);
    expect(matches({ ...matching, maxAmount: 449.99 }, tx)).toBe(false);
    expect(matches({ ...matching, variableSymbol: "202602" }, tx)).toBe(false);
  });
});

describe("payload and reliable balance calculation", () => {
  it("constructs the expected JSON shape with stable deliveryId and single-tx balances", () => {
    const tx = makeTx({ id: 987654, date: "2026-07-01", amount: -125.5, currency: "CZK" });
    const stmt = makeStatement([tx], { openingBalance: 1000, closingBalance: 874.5 });

    const first = payload("sub_abc", "operating", stmt, tx);
    const second = payload("sub_abc", "operating", stmt, tx);
    expect(first).toBe(second);

    const parsed = parsePayload(first);
    expect(parsed).toEqual({
      subscriptionId: "sub_abc",
      account: "operating",
      transaction: tx,
      balanceBefore: 1000,
      balanceAfter: 874.5,
      test: false,
      deliveryId: "sub_abc:987654",
    });
  });

  it("computes balances for solo days even when other days have multiple movements or array order is shuffled", () => {
    const day1a = makeTx({ id: 1, date: "2026-07-01", amount: 200 });
    const day1b = makeTx({ id: 2, date: "2026-07-01", amount: -50 });
    const day2solo = makeTx({ id: 3, date: "2026-07-02", amount: -100 });
    const day3a = makeTx({ id: 4, date: "2026-07-03", amount: 30 });
    const day3b = makeTx({ id: 5, date: "2026-07-03", amount: -10 });

    // Intentionally shuffled array order across days.
    const stmt = makeStatement([day3b, day2solo, day1b, day3a, day1a], {
      openingBalance: 1000,
      closingBalance: 1070,
    });

    // Day 2 has one movement; day 1 net is +150 regardless of intra-day order.
    const pDay2 = parsePayload(payload("sub-1", "main", stmt, day2solo));
    expect(pDay2.balanceBefore).toBe(1150);
    expect(pDay2.balanceAfter).toBe(1050);

    // Multi-movement days never assume an order within the day.
    for (const ambiguous of [day1a, day1b, day3a, day3b]) {
      const p = parsePayload(payload("sub-1", "main", stmt, ambiguous));
      expect(p.balanceBefore).toBeNull();
      expect(p.balanceAfter).toBeNull();
    }
  });

  it("does not assume intra-day order even for identical, canceling, or zero same-day amounts", () => {
    const a = makeTx({ id: 10, date: "2026-07-05", amount: 50 });
    const b = makeTx({ id: 11, date: "2026-07-05", amount: 0 });
    const stmt = makeStatement([a, b], { openingBalance: 100, closingBalance: 150 });

    expect(parsePayload(payload("sub", "acc", stmt, a))).toMatchObject({
      balanceBefore: null,
      balanceAfter: null,
    });
    expect(parsePayload(payload("sub", "acc", stmt, b))).toMatchObject({
      balanceBefore: null,
      balanceAfter: null,
    });
  });

  it("uses exact minor units to avoid floating-point drift across currencies", () => {
    const d1 = makeTx({ id: 1, date: "2026-07-01", amount: 0.2, currency: "CZK" });
    const d2 = makeTx({ id: 2, date: "2026-07-02", amount: 0.3, currency: "CZK" });
    const czkStmt = makeStatement([d1, d2], { currency: "CZK", openingBalance: 0.1, closingBalance: 0.6 });

    expect(parsePayload(payload("s", "a", czkStmt, d1))).toMatchObject({
      balanceBefore: 0.1,
      balanceAfter: 0.3,
    });
    expect(parsePayload(payload("s", "a", czkStmt, d2))).toMatchObject({
      balanceBefore: 0.3,
      balanceAfter: 0.6,
    });

    // Zero-decimal currency (JPY)
    const jpyTx = makeTx({ id: 3, date: "2026-07-01", amount: -250, currency: "JPY" });
    const jpyStmt = makeStatement([jpyTx], { currency: "JPY", openingBalance: 1000, closingBalance: 750 });
    expect(parsePayload(payload("s", "a", jpyStmt, jpyTx))).toMatchObject({
      balanceBefore: 1000,
      balanceAfter: 750,
    });

    // Three-decimal currency (KWD)
    const kwdTx = makeTx({ id: 4, date: "2026-07-01", amount: 0.005, currency: "KWD" });
    const kwdStmt = makeStatement([kwdTx], { currency: "KWD", openingBalance: 10.125, closingBalance: 10.13 });
    expect(parsePayload(payload("s", "a", kwdStmt, kwdTx))).toMatchObject({
      balanceBefore: 10.125,
      balanceAfter: 10.13,
    });

    // Negative balances and exact zero (never -0)
    const zeroTx = makeTx({ id: 5, date: "2026-07-01", amount: 50.25, currency: "EUR" });
    const overdraftStmt = makeStatement([zeroTx], { currency: "EUR", openingBalance: -50.25, closingBalance: 0 });
    const parsedOverdraft = parsePayload(payload("s", "a", overdraftStmt, zeroTx));
    expect(parsedOverdraft.balanceBefore).toBe(-50.25);
    expect(Object.is(parsedOverdraft.balanceAfter, 0)).toBe(true);
  });

  it("rejects sub-minor-unit precision instead of silently rounding", () => {
    const subCzk = makeTx({ id: 1, date: "2026-07-01", amount: 10.005, currency: "CZK" });
    const czkStmt = makeStatement([subCzk], { currency: "CZK", openingBalance: 100, closingBalance: 110.005 });
    expect(parsePayload(payload("s", "a", czkStmt, subCzk))).toMatchObject({
      balanceBefore: null,
      balanceAfter: null,
    });

    const subJpy = makeTx({ id: 2, date: "2026-07-01", amount: 10.5, currency: "JPY" });
    const jpyStmt = makeStatement([subJpy], { currency: "JPY", openingBalance: 100, closingBalance: 110.5 });
    expect(parsePayload(payload("s", "a", jpyStmt, subJpy))).toMatchObject({
      balanceBefore: null,
      balanceAfter: null,
    });
  });

  it("nulls balances on reconciliation failures, currency mismatches, or incomplete/corrupt statements", () => {
    // Opening/closing mismatch
    const tx1 = makeTx({ id: 1, date: "2026-07-01", amount: 100 });
    const mismatchStmt = makeStatement([tx1], { openingBalance: 1000, closingBalance: 1099.99 });
    expect(parsePayload(payload("s", "a", mismatchStmt, tx1))).toMatchObject({
      balanceBefore: null,
      balanceAfter: null,
    });

    // Currency mismatch on another transaction in the statement
    const czkTx = makeTx({ id: 1, date: "2026-07-01", amount: 100, currency: "CZK" });
    const eurTx = makeTx({ id: 2, date: "2026-07-02", amount: 50, currency: "EUR" });
    const mixedCurrencyStmt = makeStatement([czkTx, eurTx], {
      currency: "CZK",
      openingBalance: 1000,
      closingBalance: 1150,
    });
    expect(parsePayload(payload("s", "a", mixedCurrencyStmt, czkTx))).toMatchObject({
      balanceBefore: null,
      balanceAfter: null,
    });

    // Missing statement currency or balances
    expect(
      parsePayload(
        payload("s", "a", makeStatement([tx1], { currency: null, openingBalance: 1000, closingBalance: 1100 }), tx1),
      ),
    ).toMatchObject({ balanceBefore: null, balanceAfter: null });
    expect(
      parsePayload(payload("s", "a", makeStatement([tx1], { openingBalance: null, closingBalance: 1100 }), tx1)),
    ).toMatchObject({ balanceBefore: null, balanceAfter: null });
    expect(
      parsePayload(payload("s", "a", makeStatement([tx1], { openingBalance: 1000, closingBalance: null }), tx1)),
    ).toMatchObject({ balanceBefore: null, balanceAfter: null });

    // Truncated statement (transactionCount mismatch)
    const truncated: NormalizedStatement = {
      ...makeStatement([tx1], { openingBalance: 1000, closingBalance: 1100 }),
      transactionCount: 2,
    };
    expect(parsePayload(payload("s", "a", truncated, tx1))).toMatchObject({
      balanceBefore: null,
      balanceAfter: null,
    });

    // Missing or invalid date on multi-tx statement
    const badDate = makeTx({ id: 2, date: "2026-02-29", amount: 50 });
    const badDateStmt = makeStatement([tx1, badDate], { openingBalance: 1000, closingBalance: 1150 });
    expect(parsePayload(payload("s", "a", badDateStmt, tx1))).toMatchObject({
      balanceBefore: null,
      balanceAfter: null,
    });

    // Duplicate movement IDs
    const dupA = makeTx({ id: 7, date: "2026-07-01", amount: 50 });
    const dupB = makeTx({ id: 7, date: "2026-07-02", amount: 50 });
    const dupStmt = makeStatement([dupA, dupB], { openingBalance: 1000, closingBalance: 1100 });
    expect(parsePayload(payload("s", "a", dupStmt, dupA))).toMatchObject({
      balanceBefore: null,
      balanceAfter: null,
    });

    // Target tx absent from statement or mutated clone
    const validStmt = makeStatement([tx1], { openingBalance: 1000, closingBalance: 1100 });
    const outsider = makeTx({ id: 999, date: "2026-07-01", amount: 100 });
    expect(parsePayload(payload("s", "a", validStmt, outsider))).toMatchObject({
      balanceBefore: null,
      balanceAfter: null,
    });
    expect(parsePayload(payload("s", "a", validStmt, { ...tx1, amount: 200 }))).toMatchObject({
      balanceBefore: null,
      balanceAfter: null,
    });

    // Unmutated clone with matching id/amount/date/currency still resolves
    expect(parsePayload(payload("s", "a", validStmt, { ...tx1 }))).toMatchObject({
      balanceBefore: 1000,
      balanceAfter: 1100,
    });

    // Amounts beyond exact IEEE-754 minor-unit precision
    const hugeTx = makeTx({ id: 88, date: "2026-07-01", amount: 1, currency: "CZK" });
    const hugeStmt = makeStatement([hugeTx], { openingBalance: 1e15, closingBalance: 1e15 + 1 });
    expect(parsePayload(payload("s", "a", hugeStmt, hugeTx))).toMatchObject({
      balanceBefore: null,
      balanceAfter: null,
    });
  });

  it("returns null balances for the partial PDF STATEMENT_JSON fixture", () => {
    // STATEMENT_JSON omits the middle -1.0 transaction, so opening (195) + 1 + 0.01 != closing (195.01).
    const partial = Effect.runSync(parseStatementJson(STATEMENT_JSON));
    expect(parsePayload(payload("sub", "personal", partial, partial.transactions[0]!))).toMatchObject({
      balanceBefore: null,
      balanceAfter: null,
    });
  });
});

describe("testPayload", () => {
  it("produces synthetic test=true payloads with unique deliveryIds and full transaction shape", () => {
    const first = parsePayload(testPayload("sub_test", "personal"));
    const second = parsePayload(testPayload("sub_test", "personal"));

    expect(first.subscriptionId).toBe("sub_test");
    expect(first.account).toBe("personal");
    expect(first.test).toBe(true);
    expect(first.balanceBefore).toBeNull();
    expect(first.balanceAfter).toBeNull();
    expect(first.deliveryId).toMatch(/^sub_test:test:.+/);
    expect(first.deliveryId).not.toBe(second.deliveryId);
    expect(first.transaction.id).toBe(0);
    expect(first.transaction.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(Object.keys(first.transaction).sort()).toEqual(Object.keys(normalizeTransaction({})).sort());
  });
});

function payload(id: string, account: string, statement: NormalizedStatement, tx: Transaction) {
  return serializePayload(id, account, statementBalances(statement), tx);
}
