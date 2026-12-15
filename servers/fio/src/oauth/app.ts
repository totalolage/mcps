import type { OAuthApp } from "@mcps/core/oauth/app.js";
import { FIO_APP } from "../identity.js";
import { SCOPE_PAYMENTS, SCOPE_READ, SCOPE_WEBHOOKS, SCOPES } from "../mcp/permissions.js";

/** The optional scopes, each behind its own consent checkbox. */
const OPTIONAL_SCOPES: ReadonlyArray<string> = [SCOPE_PAYMENTS, SCOPE_WEBHOOKS];

const ticked = (form: URLSearchParams | undefined, scope: string) => form?.getAll("scope").includes(scope) === true;

/**
 * fio-mcp's side of the authorization server: its scopes (fio:read is always
 * granted; fio:payments and fio:webhooks only when the owner ticks their
 * consent checkboxes, which are never pre-ticked) and the consent page's
 * words for FIO accounts.
 */
export const fioOAuthApp: OAuthApp = {
  identity: FIO_APP,
  scopes: {
    supported: SCOPES,
    defaults: [SCOPE_READ],
    challenge: SCOPE_READ,
    granted: (form) => [SCOPE_READ, ...OPTIONAL_SCOPES.filter((scope) => ticked(form, scope))],
  },
  consent: {
    tools: "your FIO bank tools",
    // A box is ticked only when the owner's own submission (`posted`, a
    // page shown again after an error) ticked it.
    permissions: (requested, posted) =>
      `<label><input type="checkbox" checked disabled> Read accounts, transactions, statements and the local cache; sync; move the download marker (<code>${SCOPE_READ}</code>, required)</label>
<label><input type="checkbox" id="payments" name="scope" value="${SCOPE_PAYMENTS}"${ticked(posted, SCOPE_PAYMENTS) ? " checked" : ""}> Preview payment orders and submit them to FIO for signing in Internetbanking (<code>${SCOPE_PAYMENTS}</code>)</label>
${requested.includes(SCOPE_PAYMENTS) ? `<p class="warn">The application asks to submit payment orders. They create real batches at FIO that must still be signed in Internetbanking. Tick the box only if you want this.</p>` : ""}
<label><input type="checkbox" id="webhooks" name="scope" value="${SCOPE_WEBHOOKS}"${ticked(posted, SCOPE_WEBHOOKS) ? " checked" : ""}> Create, change, test and delete transaction subscriptions that forward new transactions of the selected accounts to operator-approved webhook targets (<code>${SCOPE_WEBHOOKS}</code>)</label>
${requested.includes(SCOPE_WEBHOOKS) ? `<p class="warn">The application asks to set up transaction subscriptions. They keep sending matching transactions to a webhook target after this session ends, until the subscription is deleted or this authorization is revoked or expires. Tick the box only if you want this.</p>` : ""}`,
    resources: {
      legend: "Accounts",
      field: "account",
      plural: "accounts",
      changed: "The accounts changed while this page was open. Review the selection and approve again.",
      none: "No FIO accounts are configured yet. Add one at /admin first.",
      noneSelected: "Select at least one account.",
    },
  },
};
