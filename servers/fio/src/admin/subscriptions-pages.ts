import { csrfField, formatTime, hidden } from "@mcps/core/admin/pages.js";
import { escapeHtml } from "@mcps/core/oauth/pages.js";
import type { Filter } from "../webhooks/model.js";

/**
 * HTML of the subscriptions tab. Every value is escaped; destinations are
 * shown by name only (their URLs and secrets never reach this module).
 */

export const SUBSCRIPTIONS = "/admin/subscriptions" as const;
export const SUBSCRIPTION_EVENTS = `${SUBSCRIPTIONS}/events` as const;

export interface SubscriptionRow {
  readonly id: string;
  readonly revision: number;
  /** The account's current name, or undefined when it was removed or its token replaced. */
  readonly account: string | undefined;
  readonly destination: string;
  /** The destination is still configured for the account (a test can be sent). */
  readonly reachable: boolean;
  readonly filter: Filter;
  readonly enabled: boolean;
  readonly pending: number;
  readonly dead: number;
  readonly createdAt: number;
}

export interface ListFilters {
  readonly account: string | undefined;
  readonly destination: string | undefined;
  readonly state: "enabled" | "paused" | "failing" | undefined;
}

export interface SubscriptionsPage {
  readonly rows: ReadonlyArray<SubscriptionRow>;
  readonly filters: ListFilters;
  /** Choices of the filter form: account ids with names, destination names. */
  readonly accounts: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  readonly destinations: ReadonlyArray<string>;
  readonly newer: string | undefined;
  readonly older: string | undefined;
  /** FIO_MCP_WEBHOOK_TARGETS could not be read: no destination is reachable. */
  readonly targetsBroken: boolean;
}

export const filterText = (filter: Filter): string => {
  const entries = Object.entries(filter).filter(([, value]) => value !== undefined);
  return entries.length === 0
    ? "every movement"
    : entries.map(([key, value]) => `${escapeHtml(key)}: <code>${escapeHtml(String(value))}</code>`).join("<br>");
};

const accountCell = (row: SubscriptionRow) =>
  row.account === undefined
    ? `<span class="unlisted">removed or token replaced</span>`
    : escapeHtml(row.account);

const destinationCell = (row: SubscriptionRow) =>
  `<strong>${escapeHtml(row.destination)}</strong>${row.reachable ? "" : `<br><span class="unlisted">not configured for this account or grant inactive</span>`}`;

const stateCell = (row: SubscriptionRow) =>
  `${row.enabled ? "<strong>enabled</strong>" : `<span class="muted">paused</span>`}<br><span class="muted">${row.pending} pending, ${row.dead} dead</span>`;

const subscriptionForm = (csrf: string, row: SubscriptionRow, action: string, label: string, extra = "") =>
  `<form method="post" action="${SUBSCRIPTIONS}/${action}">${csrfField(csrf)}${hidden("id", row.id)}${hidden("revision", String(row.revision))}${extra}<button type="submit">${escapeHtml(label)}</button></form>`;

const historyHref = (id: string) => `${SUBSCRIPTION_EVENTS}?${new URLSearchParams({ id })}`;

const subscriptionRow = (csrf: string, row: SubscriptionRow) => `<tr>
<td><code>${escapeHtml(row.id)}</code><br><span class="muted">created ${formatTime(row.createdAt)}</span></td>
<td>${accountCell(row)}</td>
<td>${destinationCell(row)}</td>
<td>${filterText(row.filter)}</td>
<td>${stateCell(row)}</td>
<td>
<a href="${escapeHtml(historyHref(row.id))}">Event history</a>
${row.enabled ? subscriptionForm(csrf, row, "pause", "Pause") : subscriptionForm(csrf, row, "resume", "Resume")}
${row.account !== undefined && row.reachable ? subscriptionForm(csrf, row, "test", "Send test") : ""}
<details><summary class="danger">Delete</summary>${subscriptionForm(
  csrf,
  row,
  "delete",
  "Delete",
  `<label><input type="checkbox" name="confirm" value="yes" required> Delete <code>${escapeHtml(row.id)}</code> and its event history</label>`,
)}</details>
</td>
</tr>`;

const option = (value: string, label: string, selected: boolean) =>
  `<option value="${escapeHtml(value)}"${selected ? " selected" : ""}>${escapeHtml(label)}</option>`;

const filterForm = (page: SubscriptionsPage) => `<form method="get" action="${SUBSCRIPTIONS}">
<label>Account <select name="account">${option("", "All", page.filters.account === undefined)}${page.accounts
  .map((account) => option(account.id, account.name, account.id === page.filters.account))
  .join("")}</select></label>
<label>Destination <select name="destination">${option("", "All", page.filters.destination === undefined)}${page.destinations
  .map((name) => option(name, name, name === page.filters.destination))
  .join("")}</select></label>
<label>State <select name="state">${option("", "All", page.filters.state === undefined)}${option(
  "enabled",
  "Enabled",
  page.filters.state === "enabled",
)}${option("paused", "Paused", page.filters.state === "paused")}${option("failing", "With dead events", page.filters.state === "failing")}</select></label>
<button type="submit">Filter</button>
</form>`;

export const subscriptionsBody = (csrf: string, page: SubscriptionsPage): string =>
  `<h1>Transaction subscriptions</h1>
<p class="muted">Subscriptions deliver filtered FIO movements to signed HTTPS destinations. Client destinations show the host and a unique identifier. Credentials and URL paths stay private. A test sends one synthetic payload now, even to a paused subscription, and is not recorded.</p>
${page.targetsBroken ? `<p class="error" role="alert">FIO_MCP_WEBHOOK_TARGETS could not be read, so no destination is available here.</p>` : ""}
${filterForm(page)}
${
  page.rows.length === 0
    ? "<p>No subscriptions match.</p>"
    : `<table><thead><tr><th>Subscription</th><th>Account</th><th>Destination</th><th>Filter</th><th>State</th><th>Actions</th></tr></thead><tbody>
${page.rows.map((row) => subscriptionRow(csrf, row)).join("\n")}
</tbody></table>`
}
${pager(page.newer, page.older, "Previous", "Next")}`;

const pager = (newer: string | undefined, older: string | undefined, newerLabel: string, olderLabel: string) =>
  newer === undefined && older === undefined
    ? ""
    : `<p>${newer === undefined ? "" : `<a href="${escapeHtml(newer)}">${escapeHtml(newerLabel)}</a> `}${
        older === undefined ? "" : `<a href="${escapeHtml(older)}">${escapeHtml(olderLabel)}</a>`
      }</p>`;

export interface AttemptView {
  readonly at: number;
  readonly status: number | null;
  readonly error: string | null;
  readonly manual: boolean;
}

export interface EventView {
  readonly id: number;
  /** The destination the event was queued for; redelivery needs it to be the subscription's still. */
  readonly target: string;
  readonly state: "pending" | "dead" | "delivered";
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly nextAt: number | null;
  readonly attempts: ReadonlyArray<AttemptView>;
  /** The payload as delivered, or undefined when it cannot be opened. */
  readonly payload: string | undefined;
}

export interface EventsPage {
  readonly row: SubscriptionRow;
  readonly events: ReadonlyArray<EventView>;
  readonly newer: string | undefined;
  readonly older: string | undefined;
}

/** Pretty JSON when the payload parses, else as stored. */
const prettyPayload = (payload: string) => {
  try {
    return JSON.stringify(JSON.parse(payload), null, 2);
  } catch {
    return payload;
  }
};

const attemptItem = (attempt: AttemptView) =>
  `<li>${formatTime(attempt.at)}: ${attempt.status === null ? "no HTTP status" : `HTTP ${attempt.status}`}${
    attempt.error === null ? "" : ` (${escapeHtml(attempt.error)})`
  }${attempt.manual ? ` <span class="muted">manual redelivery</span>` : ""}</li>`;

const eventRow = (csrf: string, row: SubscriptionRow, event: EventView) => `<tr>
<td><code>${event.id}</code>${
  event.target === row.destination ? "" : `<br><span class="muted">queued for “${escapeHtml(event.target)}”</span>`
}</td>
<td><strong>${escapeHtml(event.state)}</strong>${
  event.state === "pending" && event.nextAt !== null ? `<br><span class="muted">next attempt ${formatTime(event.nextAt)}</span>` : ""
}</td>
<td>${formatTime(event.createdAt)}<br><span class="muted">updated ${formatTime(event.updatedAt)}</span></td>
<td>${event.attempts.length === 0 ? `<span class="muted">no attempts yet</span>` : `<ol>${event.attempts.map(attemptItem).join("")}</ol>`}${
  event.state === "pending" || !row.enabled || !row.reachable || event.payload === undefined || event.target !== row.destination
    ? ""
    : subscriptionForm(csrf, row, "redeliver", "Redeliver", hidden("event", String(event.id)))
}</td>
<td>${
  event.payload === undefined
    ? `<span class="muted">The payload cannot be opened (sealed with another data key, or no longer stored).</span>`
    : `<details><summary>Payload</summary><pre>${escapeHtml(prettyPayload(event.payload))}</pre></details>`
}</td>
</tr>`;

export const eventsBody = (csrf: string, page: EventsPage): string => {
  const { row } = page;
  return `<h1>Events of <code>${escapeHtml(row.id)}</code></h1>
<p><a href="${SUBSCRIPTIONS}">All subscriptions</a></p>
<table><tbody>
<tr><th>Account</th><td>${accountCell(row)}</td></tr>
<tr><th>Destination</th><td>${destinationCell(row)}</td></tr>
<tr><th>Filter</th><td>${filterText(row.filter)}</td></tr>
<tr><th>State</th><td>${stateCell(row)}</td></tr>
<tr><th>Created</th><td>${formatTime(row.createdAt)}</td></tr>
</tbody></table>
<p class="muted">Redelivery queues a dead or delivered event again with the same delivery id, while the subscription is enabled and its destination unchanged.${
    row.enabled ? "" : " Resume the subscription to redeliver."
  } The result shows on the subscriptions page.</p>
${
  page.events.length === 0
    ? "<p>No events.</p>"
    : `<table><thead><tr><th>Movement</th><th>State</th><th>Time</th><th>Attempts</th><th>Payload</th></tr></thead><tbody>
${page.events.map((event) => eventRow(csrf, row, event)).join("\n")}
</tbody></table>`
}
${pager(page.newer, page.older, "Newer events", "Older events")}`;
};
