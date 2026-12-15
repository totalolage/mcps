import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import type { Flash } from "@mcps/core/admin/pages.js";
import type { AdminTab, AdminTabRequest, AdminTabView } from "@mcps/core/admin/tab.js";
import { field } from "@mcps/core/admin/tab.js";
import { Clock, Effect, Layer, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import type { SqlError } from "effect/sql";
import { type Account, Accounts } from "../accounts.js";
import { AppConfig } from "../config.js";
import { resolveTarget } from "../webhooks/destinations.js";
import { makeWebhookStore, type Subscription } from "../webhooks/store.js";
import { loadTargets, type Target } from "../webhooks/targets.js";
import { belongsTo, openBody, sendTest } from "../webhooks/worker.js";
import {
  type EventView,
  eventsBody,
  type ListFilters,
  SUBSCRIPTION_EVENTS,
  SUBSCRIPTIONS,
  type SubscriptionRow,
  subscriptionsBody,
} from "./subscriptions-pages.js";

/**
 * The admin UI's transaction subscriptions tab: list and filter the
 * subscriptions, pause, resume, test and delete them, read each one's event
 * history (payloads, attempts) and queue an event again. It reads the
 * subscriptions straight from the database, so it works even while no
 * destination is configured; it never calls FIO.
 *
 * Writes go through the store's revision check: every form carries the
 * revision it was rendered from, and a subscription changed since is left alone.
 */

export class SubscriptionAdminError extends Schema.TaggedError<SubscriptionAdminError>()("SubscriptionAdminError", {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

const fail = (detail: string) => Effect.fail(new SubscriptionAdminError({ detail }));

const LIST_PAGE = 50;
const EVENTS_PAGE = 25;
const MAX_OFFSET = 1_000_000;

/** A non-negative offset from the query; anything else is the first page. */
const offsetOf = (raw: string | null) => {
  if (raw === null || !/^\d{1,7}$/.test(raw)) return 0;
  return Math.min(Number(raw), MAX_OFFSET);
};

const stateOf = (raw: string | null): ListFilters["state"] =>
  raw === "enabled" || raw === "paused" || raw === "failing" ? raw : undefined;

/** Targets as the webhook service loads them; undefined when FIO_MCP_WEBHOOK_TARGETS is invalid. */
const configuredTargets = loadTargets.pipe(
  Effect.provide(Layer.merge(NodeFileSystem.layer, FetchHttpClient.layer)),
  Effect.catch((error) =>
    Effect.logWarning(`admin: webhook destinations unavailable: ${error.message}`).pipe(Effect.as(undefined)),
  ),
);

export interface SubscriptionsTabOptions {
  /** Destinations instead of FIO_MCP_WEBHOOK_TARGETS (tests). */
  readonly targets?: ReadonlyArray<Target>;
}

export const makeSubscriptionsTab = Effect.fn("SubscriptionsTab.make")(function* (options: SubscriptionsTabOptions = {}) {
  const store = yield* makeWebhookStore();
  const accounts = yield* Accounts;
  const { cache: sealing } = yield* AppConfig;
  const loaded = options.targets ?? (yield* configuredTargets);
  const targets: ReadonlyArray<Target> = loaded ?? [];

  /** Database failures are logged; the page shows no SQL. */
  const db = <A, R>(operation: string, effect: Effect.Effect<A, SqlError.SqlError, R>) =>
    effect.pipe(
      Effect.catchTag("SqlError", (cause) =>
        Effect.logError(`admin: subscriptions: failed to ${operation}`, cause).pipe(
          Effect.andThen(fail(`The database failed to ${operation}.`)),
        ),
      ),
    );

  const accountOf = (list: ReadonlyArray<Account>, sub: Subscription) => list.find((account) => belongsTo(sub, account));

  const rowOf = Effect.fnUntraced(function* (list: ReadonlyArray<Account>, sub: Subscription) {
    const account = accountOf(list, sub);
    return {
      id: sub.id,
      revision: sub.revision,
      account: account?.name,
      destination: sub.target,
      reachable: (yield* store.authorized(sub)) && account !== undefined && resolveTarget(sub,account,targets,sealing.dataKey) !== undefined,
      filter: sub.filter,
      enabled: sub.enabled,
      pending: sub.pending,
      dead: sub.dead,
      createdAt: sub.createdAt,
    } satisfies SubscriptionRow;
  });

  const listPage = (query: URLSearchParams, offset: number) =>
    `${SUBSCRIPTIONS}?${new URLSearchParams([...[...query].filter(([key]) => key !== "offset"), ["offset", String(offset)]])}`;

  const showList = (csrf: string, request: AdminTabRequest): Effect.Effect<AdminTabView> => {
    const query = request.query;
    const filters: ListFilters = {
      account: query.get("account") || undefined,
      destination: query.get("destination") || undefined,
      state: stateOf(query.get("state")),
    };
    const offset = offsetOf(query.get("offset"));
    const empty = { accounts: [], destinations: [], newer: undefined, older: undefined, targetsBroken: loaded === undefined };
    return Effect.gen(function* () {
      const list = yield* accounts.list;
      const subs = yield* db("list the subscriptions", store.list());
      const matching = subs.filter((sub) => {
        if (filters.account !== undefined && accountOf(list, sub)?.id !== filters.account) return false;
        if (filters.destination !== undefined && sub.target !== filters.destination) return false;
        if (filters.state === "enabled" && !sub.enabled) return false;
        if (filters.state === "paused" && sub.enabled) return false;
        if (filters.state === "failing" && sub.dead === 0) return false;
        return true;
      });
      const rows = yield* Effect.forEach(matching.slice(offset, offset + LIST_PAGE),(sub)=>rowOf(list,sub));
      const destinations = [...new Set([...targets.map((target) => target.name), ...subs.map((sub) => sub.target)])].sort();
      return {
        body: subscriptionsBody(csrf, {
          ...empty,
          rows,
          filters,
          accounts: list.map((account) => ({ id: account.id, name: account.name })),
          destinations,
          newer: offset === 0 ? undefined : listPage(query, Math.max(0, offset - LIST_PAGE)),
          older: offset + LIST_PAGE < matching.length ? listPage(query, offset + LIST_PAGE) : undefined,
        }),
      } satisfies AdminTabView;
    }).pipe(
      Effect.catch((error) =>
        Effect.succeed<AdminTabView>({
          body: subscriptionsBody(csrf, { ...empty, rows: [], filters }),
          error: { kind: "error", text: error.message },
          status: 500,
        }),
      ),
    );
  };

  const eventsPage = (id: string, offset: number) =>
    `${SUBSCRIPTION_EVENTS}?${new URLSearchParams({ id, ...(offset === 0 ? {} : { offset: String(offset) }) })}`;

  const showEvents = (csrf: string, request: AdminTabRequest): Effect.Effect<AdminTabView> => {
    const id = request.query.get("id") ?? "";
    const offset = offsetOf(request.query.get("offset"));
    const missing: AdminTabView = {
      body: `<h1>Subscription events</h1><p><a href="${SUBSCRIPTIONS}">All subscriptions</a></p>`,
      error: { kind: "error", text: "No such subscription." },
      status: 404,
    };
    return Effect.gen(function* () {
      const list = yield* accounts.list;
      const sub = (yield* db("list the subscriptions", store.list())).find((candidate) => candidate.id === id);
      if (sub === undefined) return missing;
      // One more than shown tells whether there is an older page.
      const history = yield* db("read the event history", store.history(sub, EVENTS_PAGE + 1, offset));
      const events = history.slice(0, EVENTS_PAGE).map(
        (event): EventView => ({
          id: event.id,
          target: event.target,
          state: event.state,
          createdAt: event.createdAt,
          updatedAt: event.updatedAt,
          nextAt: event.nextAt,
          attempts: event.attempts,
          payload: openBody(sub.id, event.id, event.body, sealing) ?? undefined,
        }),
      );
      return {
        body: eventsBody(csrf, {
          row: yield* rowOf(list, sub),
          events,
          newer: offset === 0 ? undefined : eventsPage(sub.id, Math.max(0, offset - EVENTS_PAGE)),
          older: history.length > EVENTS_PAGE ? eventsPage(sub.id, offset + EVENTS_PAGE) : undefined,
        }),
      } satisfies AdminTabView;
    }).pipe(
      Effect.catch((error) =>
        Effect.succeed<AdminTabView>({ ...missing, error: { kind: "error", text: error.message }, status: 500 }),
      ),
    );
  };

  /** The form's subscription, as it was rendered: refused when it was deleted or changed since. */
  const current = Effect.fnUntraced(function* (form: URLSearchParams) {
    const id = field(form, "id") ?? "";
    const revision = field(form, "revision") ?? "";
    const sub = (yield* db("list the subscriptions", store.list())).find((candidate) => candidate.id === id);
    if (sub === undefined) return yield* fail("The subscription no longer exists.");
    if (String(sub.revision) !== revision)
      return yield* fail(`Subscription ${sub.id} changed since the page was loaded. Review it and try again.`);
    return sub;
  });

  const refused = (sub: Subscription) => fail(`Subscription ${sub.id} changed meanwhile. Review it and try again.`);

  const setEnabled = (enabled: boolean) =>
    Effect.fn(enabled ? "SubscriptionsTab.resume" : "SubscriptionsTab.pause")(function* (form: URLSearchParams) {
      const sub = yield* current(form);
      if (sub.enabled === enabled) return { kind: "ok", text: `Subscription ${sub.id} is already ${enabled ? "enabled" : "paused"}.` } satisfies Flash;
      if (!(yield* db("update the subscription", store.update(sub, sub.target, sub.filter, enabled)))) return yield* refused(sub);
      yield* Effect.logInfo(`admin: subscription ${sub.id} ${enabled ? "resumed" : "paused"}`);
      return {
        kind: "ok",
        text: enabled
          ? `Resumed ${sub.id}. New movements and pending events are delivered again.`
          : `Paused ${sub.id}. Pending events stay queued. New arrivals will be skipped.`,
      } satisfies Flash;
    });

  /** The subscription's account and destination as configured now. */
  const destinationOf = Effect.fnUntraced(function* (sub: Subscription) {
    const account = accountOf(yield* accounts.list, sub);
    if (account === undefined) return yield* fail(`The account of ${sub.id} was removed or its token replaced.`);
    if (!(yield* store.authorized(sub))) return yield* fail("The original webhook grant is no longer active.");
    const target = resolveTarget(sub,account,targets,sealing.dataKey);
    if (target === undefined) return yield* fail(`The destination “${sub.target}” is not configured for “${account.name}”.`);
    return { account, target };
  });

  const testSubscription = Effect.fn("SubscriptionsTab.test")(function* (form: URLSearchParams) {
      const sub = yield* current(form);
      const { account, target } = yield* destinationOf(sub);
      const accepted = yield* db("send the test", sendTest(sub, account, target, store));
      yield* Effect.logInfo(`admin: test payload for subscription ${sub.id} ${accepted ? "accepted" : "refused"}`);
      return accepted
        ? ({ kind: "ok", text: `“${target.name}” accepted a test payload for ${sub.id}.` } satisfies Flash)
        : ({
            kind: "error",
            text: `“${target.name}” did not accept the test payload for ${sub.id}. Check the destination and its bearer secret.`,
          } satisfies Flash);
    });

  const redeliver = Effect.fn("SubscriptionsTab.redeliver")(function* (form: URLSearchParams) {
      const sub = yield* current(form);
      const raw = field(form, "event") ?? "";
      if (!/^[1-9]\d{0,15}$/.test(raw) || !Number.isSafeInteger(Number(raw))) return yield* fail("No such event.");
      const event = Number(raw);
      if (!sub.enabled) return yield* fail(`Resume ${sub.id} before redelivering its events.`);
      yield* destinationOf(sub);
      const now = yield* Clock.currentTimeMillis;
      if (!(yield* db("queue the event", store.redeliver(sub, event, now))))
        return yield* fail(
          `Event ${event} of ${sub.id} could not be queued. Check the event state and original destination.`,
        );
      yield* Effect.logInfo(`admin: event ${event} of subscription ${sub.id} queued again`);
      return { kind: "ok", text: `Queued event ${event} of ${sub.id} for delivery again.` } satisfies Flash;
    });

  const remove = Effect.fn("SubscriptionsTab.delete")(function* (form: URLSearchParams) {
      if (field(form, "confirm") !== "yes") return { kind: "error", text: "Tick the box to confirm the deletion." } satisfies Flash;
      const sub = yield* current(form);
      if (!(yield* db("delete the subscription", store.remove(sub)))) return yield* refused(sub);
      yield* Effect.logInfo(`admin: subscription ${sub.id} deleted`);
      return { kind: "ok", text: `Deleted ${sub.id} and its event history.` } satisfies Flash;
    });

  return {
    id: "subscriptions",
    label: "Subscriptions",
    path: SUBSCRIPTIONS,
    nav: "after-clients",
    render: showList,
    pages: [{ path: SUBSCRIPTION_EVENTS, render: showEvents }],
    actions: [
      { path: `${SUBSCRIPTIONS}/pause`, run: setEnabled(false) },
      { path: `${SUBSCRIPTIONS}/resume`, run: setEnabled(true) },
      { path: `${SUBSCRIPTIONS}/test`, run: testSubscription },
      { path: `${SUBSCRIPTIONS}/redeliver`, run: redeliver },
      { path: `${SUBSCRIPTIONS}/delete`, run: remove },
    ],
  } satisfies AdminTab;
});
