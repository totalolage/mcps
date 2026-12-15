import { csrfField, type Flash, formatTime, hidden } from "@mcps/core/admin/pages.js";
import { ADMIN_PATH } from "@mcps/core/admin/sessions.js";
import { type AdminActionContext, type AdminTab, type AdminTabRequest, field } from "@mcps/core/admin/tab.js";
import { escapeHtml, TOTP_FIELD } from "@mcps/core/oauth/pages.js";
import { Effect, type Redacted } from "effect";
import { tokenHint } from "../accounts.js";
import { makeAccountAdmin, type RemovedCache } from "./accounts.js";
import { type ProbeStatus, probeFailure } from "./probe-store.js";
import { makeProbeWorker } from "./probe-worker.js";

/**
 * The admin UI's Fio accounts tab at /admin: add, rename, test, replace the
 * token of, and remove accounts. Tokens are never rendered, only their last
 * four characters.
 */

interface AccountRow {
  readonly id: string;
  readonly name: string;
  /** Last four characters of the token. */
  readonly tokenHint: string;
  readonly accountNumber: string | undefined;
  readonly currency: string | undefined;
  readonly createdAt: number;
  readonly tokenUpdatedAt: number;
  readonly activationSeconds: number;
  readonly probe: ProbeStatus | undefined;
}

// A discrete SVG animation keeps the admin CSP script-free and never reloads
// an in-progress form. Each second moves the next line into the viewport.
const activationHint = (seconds: number) => {
  if (seconds <= 0) return "";
  const time = (n: number) => `${Math.floor(n / 60)}:${String(n % 60).padStart(2, "0")}`;
  const frames = Array.from({ length: seconds + 1 }, (_, i) => i);
  return `<div class="muted">Activation estimate<br>
<svg width="4em" height="1.25em" viewBox="0 0 64 20" overflow="hidden" role="timer" aria-label="${time(seconds)} remaining at page load">
<text fill="#814600" font-family="monospace" font-size="16" font-weight="bold">
${frames.map((i) => `<tspan x="0" y="${15 + 20 * i}">${time(seconds - i)}</tspan>`).join("")}
<animateTransform attributeName="transform" type="translate" calcMode="discrete" dur="${seconds + 1}s" values="${frames.map((i) => `0 ${-20 * i}`).join(";")}" fill="freeze"/>
</text></svg></div>`;
};

const probeText: Record<ProbeStatus, string> = {
  uploading: "Submitting the test order. Refresh for results.",
  pending: "Payment check scheduled after activation. Refresh for results.",
  accepted: "Payment uploads confirmed. Decline the test order in Internetbanking.",
  denied: "Fio denied the payment upload.",
  unknown: "Upload outcome unknown. Check pending orders in Internetbanking. This check will not retry.",
  rejected: "Test order rejected. Payment rights unknown.",
  skipped: "Payment check skipped. Payment rights unknown.",
};

const probeNotice = (target: string) =>
  target
    ? `${hidden("displayedTarget", target)}
<p class="muted">A new token schedules a real 0.01 CZK order to ${escapeHtml(target)} after five minutes. Decline it in Internetbanking.</p>`
    : "";

const accountRow = (csrf: string, row: AccountRow, target: string) => `<tr>
<td><strong>${escapeHtml(row.name)}</strong></td>
<td><code>…${escapeHtml(row.tokenHint)}</code><br><span class="muted">${row.probe ? escapeHtml(probeText[row.probe]) : "Payment rights unknown"}</span></td>
<td>${escapeHtml(row.accountNumber ?? "learned from statements")}${row.currency === undefined ? "" : ` (${escapeHtml(row.currency)})`}</td>
<td>${formatTime(row.createdAt)}<br><span class="muted">token set ${formatTime(row.tokenUpdatedAt)}</span></td>
<td>
${activationHint(row.activationSeconds)}
<form method="post" action="/admin/accounts/test">${csrfField(csrf)}${hidden("id", row.id)}<button type="submit">Test token</button></form>
<details><summary>Rename</summary><form method="post" action="/admin/accounts/rename">${csrfField(csrf)}${hidden("id", row.id)}
<label>New name <input type="text" name="name" value="${escapeHtml(row.name)}" maxlength="256" required></label>
<button type="submit">Rename</button><span class="muted">Connected clients keep access.</span></form></details>
<details><summary>Replace token</summary><form method="post" action="/admin/accounts/rotate">${csrfField(csrf)}${hidden("id", row.id)}
<label>New FIO token <input type="password" name="token" autocomplete="off" required></label>
${probeNotice(target)}<button type="submit">Replace</button><span class="muted">Connected clients lose this account until they reconnect and select it again.</span></form></details>
<details><summary class="danger">Remove</summary><form method="post" action="/admin/accounts/remove">${csrfField(csrf)}${hidden("id", row.id)}
<label><input type="radio" name="cache" value="keep" checked> Keep cached transactions</label>
<label><input type="radio" name="cache" value="purge"> Delete cached transactions</label>
<label><input type="checkbox" name="confirm" value="yes" required> Remove “${escapeHtml(row.name)}”</label>
<button type="submit">Remove</button></form></details>
</td>
</tr>`;

const accountsBody = (csrf: string, accounts: ReadonlyArray<AccountRow>, target: string, secondFactor: boolean) =>
  `<h1>FIO accounts</h1>
<p class="muted">Tokens are stored encrypted and never shown; only their last four characters are. Renaming keeps every client's access; replacing a token removes the account from existing client authorizations.</p>
${accounts.some((row) => row.activationSeconds > 0) ? "<p>Fio can return HTTP 500 for up to five minutes after issuing a token. The countdown estimates that delay from when the server saved the token. You can test an older token right away.</p>" : ""}
${
  accounts.length === 0
    ? "<p>No accounts yet. Add one below.</p>"
    : `<table><thead><tr><th>Name</th><th>Token</th><th>Account</th><th>Added</th><th>Actions</th></tr></thead><tbody>
${accounts.map((row) => accountRow(csrf, row, target)).join("\n")}
</tbody></table>`
}
<h2>Add an account</h2>
<form method="post" action="/admin/accounts/add">
${csrfField(csrf)}
<label>Name <input type="text" name="name" maxlength="256" required></label>
<label>FIO token <input type="password" name="token" autocomplete="off" required></label>
<label>Account number (optional, without bank code) <input type="text" name="accountNumber" inputmode="numeric" maxlength="10"></label>
<label>Currency (optional, e.g. CZK) <input type="text" name="currency" maxlength="3"></label>
${probeNotice(target)}<p><button type="submit">Add account</button></p>
</form>
<h2>Automatic payment rights checks</h2>
<p>Enter your own Czech account to check future tokens. Each new token for a different CZK account will attempt one real 0.01 CZK order after five minutes. Decline the order in Fio Internetbanking. Saving this setting never sends an order.</p>
<form method="post" action="/admin/accounts/probe-target">
${csrfField(csrf)}
<label>Test target account <input type="text" name="target" value="${escapeHtml(target)}" placeholder="123456789/2010" maxlength="22" autocomplete="off"></label>
<p class="muted">Leave blank to turn checks off. Changing the target cancels waiting checks. An upload already in progress may still complete.</p>
${secondFactor ? TOTP_FIELD : ""}
<button type="submit">Save test target</button>
</form>`;

const quoted = (names: ReadonlyArray<string>) => names.map((name) => `“${name}”`).join(", ");

/** `accounts` kept data because a token they have, or had, is bound to the same bank account. */
const purgedText = (deleted: number, accounts: ReadonlyArray<string>): string => {
  const holders = `${quoted(accounts)} ${accounts.length === 1 ? "has or had a token" : "have or had tokens"} for the same bank account`;
  if (deleted > 0 && accounts.length > 0) return `Its cached transactions were deleted, except where ${holders}.`;
  if (deleted > 0) return "Its cached transactions were deleted.";
  if (accounts.length > 0) return `Its cached transactions were kept: ${holders}.`;
  return "Nothing was cached under its tokens, so nothing was deleted.";
};

const removedCacheText = (cache: RemovedCache): string => {
  switch (cache.kind) {
    case "kept":
      return "Its cached transactions were kept.";
    case "purged": {
      const text = purgedText(cache.deleted, cache.accounts);
      if (cache.unattributed === 0) return text;
      const one = cache.unattributed === 1;
      const which = one ? "1 cached bank account" : `${cache.unattributed} cached bank accounts`;
      return `${text} ${which} could not be linked to any configured account and ${one ? "was" : "were"} not touched.`;
    }
  }
};

export const makeAccountsTab = Effect.fn("AccountsTab.make")(function* (dataKey: Redacted.Redacted<Uint8Array>) {
  const admin = yield* makeAccountAdmin(dataKey);

  const worker = yield* makeProbeWorker(admin);
  yield* Effect.forkScoped(worker.loop);

  const render = Effect.fn("AccountsTab.render")(
    function* (csrf: string, request: AdminTabRequest) {
      const records = yield* admin.records;
      const target = yield* admin.probes.target.pipe(Effect.mapError(probeFailure));
      const statuses = yield* admin.probes.statuses.pipe(Effect.mapError(probeFailure));
      const rows = records.map((record) => ({
        id: record.account.id,
        name: record.account.name,
        tokenHint: tokenHint(record.account.token),
        accountNumber: record.account.configuredAccountNumber,
        currency: record.account.configuredCurrency,
        createdAt: record.createdAt,
        tokenUpdatedAt: record.tokenUpdatedAt,
        activationSeconds: record.activationSeconds,
        probe: statuses.get(record.account.tokenFingerprint),
      }));
      return { body: accountsBody(csrf, rows, target, request.secondFactor) };
    },
    Effect.catch((error) =>
      Effect.succeed({ body: "<h1>FIO accounts</h1>", error: { kind: "error", text: error.message } as Flash }),
    ),
  );

  const idOf = (form: URLSearchParams) => field(form, "id") ?? "";

  const addAccount = (form: URLSearchParams) =>
    admin
      .add(
        {
          name: field(form, "name") ?? "",
          token: field(form, "token") ?? "",
          accountNumber: field(form, "accountNumber"),
          currency: field(form, "currency"),
        },
        field(form, "displayedTarget") ?? "",
      )
      .pipe(
        Effect.map(
          (name): Flash => ({
            kind: "ok",
            text: `Added “${name}”. Connected clients see it after they reconnect and select it.`,
          }),
        ),
      );

  const renameAccount = (form: URLSearchParams) =>
    admin
      .rename(idOf(form), field(form, "name") ?? "")
      .pipe(Effect.map((name): Flash => ({ kind: "ok", text: `Renamed to “${name}”.` })));

  const rotateToken = (form: URLSearchParams) =>
    admin.rotate(idOf(form), field(form, "token") ?? "", field(form, "displayedTarget") ?? "").pipe(
      Effect.map(
        (name): Flash => ({
          kind: "ok",
          text: `Replaced the token of “${name}”. Clients authorized before must reconnect and select the account again.`,
        }),
      ),
    );

  const removeAccount = (form: URLSearchParams) => {
    if (field(form, "confirm") !== "yes")
      return Effect.succeed<Flash>({ kind: "error", text: "Tick the box to confirm the removal." });
    return admin
      .remove(idOf(form), field(form, "cache") === "purge")
      .pipe(Effect.map(({ name, cache }): Flash => ({ kind: "ok", text: `Removed “${name}”. ${removedCacheText(cache)}` })));
  };

  const testToken = (form: URLSearchParams) =>
    admin.test(idOf(form)).pipe(
      Effect.map(
        ({ name, latestStatement }): Flash => ({
          kind: "ok",
          text: `FIO accepted the token of “${name}” for reading${latestStatement === undefined ? "" : ` (latest statement ${latestStatement})`}. This does not show whether it may submit payment orders.`,
        }),
      ),
    );

  return {
    id: "accounts",
    label: "Accounts",
    path: ADMIN_PATH,
    nav: "first",
    render,
    actions: [
      {
        path: `${ADMIN_PATH}/accounts/probe-target`,
        run: Effect.fn("AccountsTab.saveTarget")(function* (form: URLSearchParams, context: AdminActionContext) {
          const factor = yield* context.checkSecondFactor;
          if (factor._tag !== "Accepted")
            return { kind: "error", text: "Could not verify the authentication code. Target unchanged." } satisfies Flash;
          const value = field(form, "target");
          if (value === undefined) return { kind: "error", text: "Missing test target account." } satisfies Flash;
          const target = yield* admin.setTarget(value);
          return {
            kind: "ok",
            text: target ? "Saved the test target for future tokens." : "Automatic payment checks are off.",
          } satisfies Flash;
        }),
      },
      { path: `${ADMIN_PATH}/accounts/add`, run: addAccount },
      { path: `${ADMIN_PATH}/accounts/rename`, run: renameAccount },
      { path: `${ADMIN_PATH}/accounts/rotate`, run: rotateToken },
      { path: `${ADMIN_PATH}/accounts/remove`, run: removeAccount },
      { path: `${ADMIN_PATH}/accounts/test`, run: testToken },
    ],
  } satisfies AdminTab;
});
