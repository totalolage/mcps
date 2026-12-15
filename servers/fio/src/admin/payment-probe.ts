import type { Principal } from "@mcps/core/transport/principal.js";
import { Clock, Effect, Predicate } from "effect";
import type { Account } from "../accounts.js";
import { pragueDateOf } from "../cache/dates.js";
import type { PaymentControlsShape, SubmitSuccess } from "../payment-controls.js";
import { buildImportXml, type Payer, type PaymentOrder } from "../payments.js";

/** Only a bank-accepted order proves upload access. It still needs manual authorization. */
export type ProbeOutcome = "accepted" | "denied" | "unknown" | "rejected" | "skipped";

/** `[prefix-]number/bankCode`; prefix 1-6 digits, number 1-10 digits, bankCode 4 digits. */
const RECIPIENT = /^(?:(\d{1,6})-)?(\d{1,10})\/(\d{4})$/;

/** Payer account numbers are plain 1-10 digit strings (no bank code, no prefix). */
const PAYER_ACCOUNT = /^\d{1,10}$/;

/** Fio's own bank code: only then is a self-payment check meaningful. */
export const FIO_BANK_CODE = "2010";

/** Message shown on the FIO signing screen so the operator knows to refuse it. */
const PROBE_MESSAGE = "DECLINE this admin token probe";

/** Removes leading zeroes; an all-zero or empty input becomes "". */
const stripLeadingZeros = (digits: string): string => digits.replace(/^0+/, "");

interface ParsedRecipient {
  readonly accountTo: string;
  readonly bankCode: string;
  /** "" when no prefix or an all-zero prefix (which is equivalent). */
  readonly prefixCanonical: string;
  /** "" only when the number is zero-only (invalid target). */
  readonly numberCanonical: string;
}

const parseRecipient = (recipient: string): ParsedRecipient | undefined => {
  const match = RECIPIENT.exec(recipient);
  if (match === null) return undefined;
  const rawPrefix = match[1];
  const rawNumber = match[2] ?? "";
  const bankCode = match[3] ?? "";
  return {
    accountTo: rawPrefix === undefined ? rawNumber : `${rawPrefix}-${rawNumber}`,
    bankCode,
    prefixCanonical: rawPrefix === undefined ? "" : stripLeadingZeros(rawPrefix),
    numberCanonical: stripLeadingZeros(rawNumber),
  };
};

/**
 * True when `recipient` is a well-formed domestic probe target: the account
 * number is not zero-only and the bank code is not 0000. Admin UIs can use
 * this to refuse a value that would be skipped at probe time.
 */
export const validProbeTarget = (recipient: string): boolean => {
  const parsed = parseRecipient(recipient);
  return parsed !== undefined && parsed.numberCanonical !== "" && parsed.bankCode !== "0000";
};

/**
 * True when `recipient` names the payer. Only compared when the recipient's
 * bank code is 2010; leading zeroes on either side do not change identity,
 * and an all-zero prefix is treated the same as no prefix.
 */
const isSelf = (payerAccount: string, recipient: ParsedRecipient): boolean =>
  recipient.bankCode === FIO_BANK_CODE &&
  recipient.prefixCanonical === "" &&
  stripLeadingZeros(payerAccount) === recipient.numberCanonical;

const probeOrder = (recipient: ParsedRecipient, date: string): PaymentOrder => ({
  type: "domestic",
  amount: 0.01,
  currency: "CZK",
  accountTo: recipient.accountTo,
  bankCode: recipient.bankCode,
  date,
  messageForRecipient: PROBE_MESSAGE,
});

const probePrincipal = (account: Account): Principal => ({
  subject: "admin-token-probe",
  scopes: [],
  resources: [account.tokenFingerprint],
});

/**
 * `PaymentControls.submit` returns success whenever FIO answered with a
 * parseable response, so the probe reads the parsed outcome off the result.
 * Only `accepted` confirms the token; the other XML outcomes are
 * `rejected`/`unknown` on their own terms.
 */
const outcomeOfSuccess = (success: SubmitSuccess): ProbeOutcome => {
  const result = success.result;
  if (!Predicate.isObject(result) || !("outcome" in result)) return "unknown";
  const { outcome } = result;
  return outcome === "accepted" || outcome === "rejected" ? outcome : "unknown";
};

const outcomeOfFailure = (failure: { readonly _tag: string }): ProbeOutcome => {
  switch (failure._tag) {
    case "PermissionDenied":
      return "denied";
    case "UploadOutcomeUnknown":
      return "unknown";
    default:
      return "rejected";
  }
};

/**
 * Submits one probe payment and reports what it meant for the token:
 *
 * - `accepted`:  the batch was created in FIO (the token may submit orders).
 * - `denied`:    FIO explicitly refused on permission grounds.
 * - `unknown`:   the upload's outcome is ambiguous (transport / 5xx);
 *                nothing further is attempted here.
 * - `rejected`:  FIO rejected the batch for a non-permission reason, or the
 *                upload was refused before dispatch.
 * - `skipped`:   a precondition failed; no request reached FIO.
 */
export const submitProbe = Effect.fn("TokenProbes.submit")(function* (
  controls: PaymentControlsShape,
  account: Account,
  payer: Payer,
  recipient: string,
  idempotencyKey: string,
): Effect.fn.Return<ProbeOutcome> {
  if (payer.currency !== "CZK") return "skipped";
  if (!PAYER_ACCOUNT.test(payer.accountNumber)) return "skipped";
  const parsed = parseRecipient(recipient);
  if (parsed === undefined || parsed.numberCanonical === "" || parsed.bankCode === "0000") return "skipped";
  if (isSelf(payer.accountNumber, parsed)) return "skipped";

  const order = probeOrder(parsed, pragueDateOf(yield* Clock.currentTimeMillis));
  const xml = yield* buildImportXml([order], payer).pipe(Effect.orElseSucceed(() => undefined));
  if (xml === undefined) return "skipped";

  return yield* controls
    .submit({ principal: probePrincipal(account), account, payer, orders: [order], xml, idempotencyKey })
    .pipe(Effect.match({ onSuccess: outcomeOfSuccess, onFailure: outcomeOfFailure }));
});
