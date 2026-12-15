import { randomUUID } from "node:crypto";
import { Option, Predicate, Schema } from "effect";
import type { NormalizedStatement, Transaction } from "../statement.js";

const CURRENCY_CODE = /^[A-Za-z]{3}$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const DECIMAL_NUMBER = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/;

// ISO 4217 currencies whose minor-unit exponent differs from 2.
const ZERO_DECIMAL_CURRENCIES: ReadonlySet<string> = new Set([
  "BIF",
  "CLP",
  "DJF",
  "GNF",
  "ISK",
  "JPY",
  "KMF",
  "KRW",
  "PYG",
  "RWF",
  "UGX",
  "UYI",
  "VND",
  "VUV",
  "XAF",
  "XOF",
  "XPF",
]);
const THREE_DECIMAL_CURRENCIES: ReadonlySet<string> = new Set(["BHD", "IQD", "JOD", "KWD", "LYD", "OMR", "TND"]);
const FOUR_DECIMAL_CURRENCIES: ReadonlySet<string> = new Set(["CLF", "UYW"]);

// Largest magnitude below which IEEE-754 double ULP stays strictly smaller than 10^-decimals.
const MAX_EXACT_BY_DECIMALS: Readonly<Record<number, number>> = {
  0: 2 ** 53,
  2: 2 ** 46,
  3: 2 ** 43,
  4: 2 ** 39,
};

const MAX_SAFE_MINOR = BigInt(Number.MAX_SAFE_INTEGER);

const nonEmptyText = (description: string) =>
  Schema.String.check(
    Schema.isMinLength(1, { message: "must not be empty" }),
    Schema.makeFilter((value: string) => value.trim().length > 0, {
      message: "must not be blank",
    }),
  ).annotate({ description });

const nonNegativeAmount = (description: string) =>
  Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0, { message: "must be at least 0" })).annotate({ description });

const currencyField = Schema.String.check(
  Schema.isPattern(CURRENCY_CODE, { message: "must be a 3-letter ISO 4217 currency code" }),
).annotate({ description: "Currency code (ISO 4217, e.g. CZK), case-insensitive exact match." });

export const FilterSchema = Schema.Struct({
  direction: Schema.optionalKey(
    Schema.Literals(["credit", "debit"]).annotate({
      description: "Transaction direction: credit (amount > 0) or debit (amount < 0).",
    }),
  ),
  minAmount: Schema.optionalKey(nonNegativeAmount("Minimum absolute amount (inclusive magnitude).")),
  maxAmount: Schema.optionalKey(nonNegativeAmount("Maximum absolute amount (inclusive magnitude).")),
  currency: Schema.optionalKey(currencyField),
  counterpartyAccount: Schema.optionalKey(nonEmptyText("Counterparty account number, exact or in account/bankCode form.")),
  counterpartyBankCode: Schema.optionalKey(nonEmptyText("Counterparty bank code, exact.")),
  counterpartyNameContains: Schema.optionalKey(nonEmptyText("Case-insensitive substring of counterpartyName.")),
  messageContains: Schema.optionalKey(nonEmptyText("Case-insensitive substring of messageForRecipient or comment.")),
  variableSymbol: Schema.optionalKey(nonEmptyText("Variable symbol, exact (preserves leading zeroes).")),
  constantSymbol: Schema.optionalKey(nonEmptyText("Constant symbol, exact (preserves leading zeroes).")),
  specificSymbol: Schema.optionalKey(nonEmptyText("Specific symbol, exact (preserves leading zeroes).")),
  type: Schema.optionalKey(nonEmptyText("Movement type, exact (as Fio names it).")),
}).check(
  Schema.makeFilter(
    (filter) => filter.minAmount === undefined || filter.maxAmount === undefined || filter.minAmount <= filter.maxAmount,
    { message: "minAmount must be less than or equal to maxAmount" },
  ),
);

export type Filter = typeof FilterSchema.Type;

export interface WebhookPayload {
  readonly subscriptionId: string;
  readonly account: string;
  readonly transaction: Transaction;
  readonly balanceBefore: number | null;
  readonly balanceAfter: number | null;
  readonly test: boolean;
  readonly deliveryId: string;
}

const FILTER_KEYS: ReadonlySet<string> = new Set(Object.keys(FilterSchema.fields));
const decodeFilter = Schema.decodeUnknownOption(FilterSchema);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!Predicate.isObject(value) || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Validates a webhook filter object, rejecting unknown keys, blank strings, negative/non-finite bounds, and minAmount > maxAmount. */
export function validFilter(filter: unknown): boolean {
  if (!isPlainObject(filter)) return false;
  const defined: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(filter)) {
    if (!FILTER_KEYS.has(key)) return false;
    if (value !== undefined) defined[key] = value;
  }
  return Option.isSome(decodeFilter(defined));
}

function includesCaseInsensitive(haystack: string | null, needle: string): boolean {
  return haystack?.toLowerCase().includes(needle.toLowerCase()) ?? false;
}

function matchesCounterpartyAccount(tx: Transaction, expected: string): boolean {
  if (tx.counterpartyAccount === null) return false;
  if (tx.counterpartyAccount === expected) return true;
  if (tx.counterpartyBankCode === null) return false;
  return `${tx.counterpartyAccount}/${tx.counterpartyBankCode}` === expected;
}

/** Evaluates all defined filter predicates with AND semantics; invalid filters fail closed. */
export function matches(filter: Filter, tx: Transaction): boolean {
  if (!validFilter(filter)) return false;

  if (filter.direction !== undefined) {
    if (tx.amount === null || !Number.isFinite(tx.amount)) return false;
    if (filter.direction === "credit" && tx.amount <= 0) return false;
    if (filter.direction === "debit" && tx.amount >= 0) return false;
  }

  if (filter.minAmount !== undefined || filter.maxAmount !== undefined) {
    if (tx.amount === null || !Number.isFinite(tx.amount)) return false;
    const magnitude = Math.abs(tx.amount);
    if (filter.minAmount !== undefined && magnitude < filter.minAmount) return false;
    if (filter.maxAmount !== undefined && magnitude > filter.maxAmount) return false;
  }

  if (filter.currency !== undefined) {
    if (tx.currency === null || tx.currency.toUpperCase() !== filter.currency.toUpperCase()) return false;
  }

  if (filter.counterpartyAccount !== undefined && !matchesCounterpartyAccount(tx, filter.counterpartyAccount)) {
    return false;
  }

  if (filter.counterpartyBankCode !== undefined && tx.counterpartyBankCode !== filter.counterpartyBankCode) {
    return false;
  }

  if (
    filter.counterpartyNameContains !== undefined &&
    !includesCaseInsensitive(tx.counterpartyName, filter.counterpartyNameContains)
  ) {
    return false;
  }

  if (filter.messageContains !== undefined) {
    const inMessage = includesCaseInsensitive(tx.messageForRecipient, filter.messageContains);
    const inComment = includesCaseInsensitive(tx.comment, filter.messageContains);
    if (!inMessage && !inComment) return false;
  }

  if (filter.variableSymbol !== undefined && tx.variableSymbol !== filter.variableSymbol) return false;
  if (filter.constantSymbol !== undefined && tx.constantSymbol !== filter.constantSymbol) return false;
  if (filter.specificSymbol !== undefined && tx.specificSymbol !== filter.specificSymbol) return false;
  if (filter.type !== undefined && tx.type !== filter.type) return false;

  return true;
}

function currencyDecimals(currency: string): number {
  if (ZERO_DECIMAL_CURRENCIES.has(currency)) return 0;
  if (THREE_DECIMAL_CURRENCIES.has(currency)) return 3;
  if (FOUR_DECIMAL_CURRENCIES.has(currency)) return 4;
  return 2;
}

function isIsoCalendarDate(value: string | null): value is string {
  if (value === null || !ISO_DATE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(value);
}

function toMinorUnits(value: number, decimals: number): bigint | null {
  if (!Number.isFinite(value)) return null;
  if (value === 0) return 0n;

  const maxExact = MAX_EXACT_BY_DECIMALS[decimals] ?? Number.MAX_SAFE_INTEGER;
  if (Math.abs(value) >= maxExact) return null;

  const match = DECIMAL_NUMBER.exec(value.toString());
  if (match === null) return null;

  const negative = match[1] === "-";
  const intPart = match[2] ?? "0";
  const fracPart = match[3] ?? "";
  const exponent = match[4] === undefined ? 0 : Number.parseInt(match[4], 10);
  const digits = intPart + fracPart;
  const shift = exponent - fracPart.length + decimals;

  let magnitude: bigint;
  if (shift >= 0) {
    magnitude = BigInt(digits) * 10n ** BigInt(shift);
  } else {
    const drop = -shift;
    const cut = digits.length - drop;
    const dropped = cut <= 0 ? digits : digits.slice(cut);
    if (!/^0*$/.test(dropped)) return null;
    magnitude = cut <= 0 ? 0n : BigInt(digits.slice(0, cut));
  }

  if (magnitude > MAX_SAFE_MINOR) return null;
  return negative && magnitude !== 0n ? -magnitude : magnitude;
}

function fromMinorUnits(minor: bigint, decimals: number): number | null {
  if (minor === 0n) return 0;
  const negative = minor < 0n;
  const abs = negative ? -minor : minor;
  if (abs > MAX_SAFE_MINOR) return null;

  let text: string;
  if (decimals === 0) {
    text = negative ? `-${abs.toString()}` : abs.toString();
  } else {
    const raw = abs.toString().padStart(decimals + 1, "0");
    const split = raw.length - decimals;
    const intPart = raw.slice(0, split);
    const fracPart = raw.slice(split).replace(/0+$/, "");
    const body = fracPart.length === 0 ? intPart : `${intPart}.${fracPart}`;
    text = negative ? `-${body}` : body;
  }

  const num = Number(text);
  return toMinorUnits(num, decimals) === minor ? num : null;
}

const UNKNOWN_BALANCES: { readonly balanceBefore: null; readonly balanceAfter: null } = {
  balanceBefore: null,
  balanceAfter: null,
};

type Balances = Pick<WebhookPayload, "balanceBefore" | "balanceAfter">;
type BalanceLookup = (tx: Transaction) => Balances;
const unknownBalances: BalanceLookup = () => UNKNOWN_BALANCES;

// Reconcile once per statement. Group by booking day because Fio does not
// guarantee the order within a day. Earlier days contribute their net totals.
export function statementBalances(statement: NormalizedStatement): BalanceLookup {
  const { info, transactions } = statement;
  const currency = info.currency?.trim().toUpperCase();
  if (
    !currency ||
    !CURRENCY_CODE.test(currency) ||
    statement.transactionCount !== transactions.length ||
    info.openingBalance === null ||
    info.closingBalance === null
  )
    return unknownBalances;
  const decimals = currencyDecimals(currency);
  const opening = toMinorUnits(info.openingBalance, decimals);
  const closing = toMinorUnits(info.closingBalance, decimals);
  if (opening === null || closing === null) return unknownBalances;

  const seen = new Set<number>();
  const days = new Map<string, { net: bigint; only: Transaction | null }>();
  for (const tx of transactions) {
    if (tx.id === null || seen.has(tx.id) || tx.currency?.trim().toUpperCase() !== currency || tx.amount === null)
      return unknownBalances;
    seen.add(tx.id);
    const minor = toMinorUnits(tx.amount, decimals);
    if (minor === null || (transactions.length > 1 && !isIsoCalendarDate(tx.date))) return unknownBalances;
    const day = tx.date ?? "";
    const prior = days.get(day);
    days.set(day, { net: (prior?.net ?? 0n) + minor, only: prior ? null : tx });
  }

  let running = opening;
  const byId = new Map<number, { tx: Transaction; balances: Balances }>();
  for (const date of [...days.keys()].sort()) {
    const { net, only } = days.get(date)!;
    const before = running;
    running += net;
    if (only && only.id !== null) {
      const balanceBefore = fromMinorUnits(before, decimals);
      const balanceAfter = fromMinorUnits(running, decimals);
      if (balanceBefore !== null && balanceAfter !== null)
        byId.set(only.id, { tx: only, balances: { balanceBefore, balanceAfter } });
    }
  }
  if (running !== closing) return unknownBalances;
  return (tx) => {
    const entry = tx.id === null ? undefined : byId.get(tx.id);
    return entry && entry.tx.date === tx.date && entry.tx.amount === tx.amount && entry.tx.currency === tx.currency
      ? entry.balances
      : UNKNOWN_BALANCES;
  };
}

/** Serializes a real webhook delivery payload with stable deliveryId `${subscriptionId}:${tx.id}`. */
export function payload(subscriptionId: string, account: string, balances: BalanceLookup, tx: Transaction): string {
  const { balanceBefore, balanceAfter } = balances(tx);
  const body: WebhookPayload = {
    subscriptionId,
    account,
    transaction: tx,
    balanceBefore,
    balanceAfter,
    test: false,
    deliveryId: `${subscriptionId}:${tx.id}`,
  };
  return JSON.stringify(body);
}

/** Serializes a synthetic test webhook delivery with test=true and a unique deliveryId per call. */
export function testPayload(subscriptionId: string, account: string): string {
  const transaction: Transaction = {
    id: 0,
    date: new Date().toISOString().slice(0, 10),
    amount: 0,
    currency: "CZK",
    counterpartyAccount: null,
    counterpartyName: "Test counterparty",
    counterpartyBankCode: null,
    counterpartyBankName: null,
    counterpartyBic: null,
    constantSymbol: null,
    variableSymbol: null,
    specificSymbol: null,
    userIdentification: null,
    messageForRecipient: "Synthetic test webhook delivery",
    type: "Test",
    executedBy: null,
    details: null,
    comment: null,
    instructionId: null,
    payerReference: null,
  };
  const body: WebhookPayload = {
    subscriptionId,
    account,
    transaction,
    balanceBefore: null,
    balanceAfter: null,
    test: true,
    deliveryId: `${subscriptionId}:test:${randomUUID()}`,
  };
  return JSON.stringify(body);
}
