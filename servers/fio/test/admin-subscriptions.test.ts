import { assert, describe, it } from "@effect/vitest";
import type { Flash } from "@mcps/core/admin/pages.js";
import type { AdminActionContext, AdminTab } from "@mcps/core/admin/tab.js";
import { Effect, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, beforeEach, expect, vi, it as vitest } from "vitest";
import { type Account, Accounts, makeAccounts, toAccount } from "../src/accounts.js";
import { makeSubscriptionsTab } from "../src/admin/subscriptions-tab.js";
import { SERVER_MIGRATIONS } from "../src/cache/db.js";
import { type CacheSealing, PLAINTEXT, sealValue } from "../src/cache/encryption.js";
import { AppConfig } from "../src/config.js";
import type { Filter } from "../src/webhooks/model.js";
import { MAX_ATTEMPTS, makeWebhookStore, type Subscription, type WebhookStore } from "../src/webhooks/store.js";
import type { Target } from "../src/webhooks/targets.js";
import { memoryDatabase } from "./support/database.js";
import { type InProcessHarness, PASSWORD, PUBLIC_URL, startOAuth } from "./support/oauth.js";
import { testConfig } from "./support/transport.js";

const T0 = 1_750_000_000_000;
const KEY = Redacted.make(new Uint8Array(32).fill(3));
const OTHER_KEY = Redacted.make(new Uint8Array(32).fill(4));

const accountOf = (name: string, token: string, id: string) =>
  toAccount({ name, token: Redacted.make(token), accountNumber: undefined, currency: undefined }, id);

const MAIN = accountOf("main", "token-main", "acct_main");
const SAVINGS = accountOf("savings", "token-savings", "acct_savings");

const payloadOf = (sub: Subscription, id: number, note = "Rent") =>
  JSON.stringify({ subscriptionId: sub.id, deliveryId: `${sub.id}:${id}`, test: false, transaction: { id, messageForRecipient: note } });

const context: AdminActionContext = {
  checkSecondFactor: Effect.succeed({ _tag: "Accepted", value: undefined }),
  files: [],
};

interface Fixture {
  readonly tab: AdminTab;
  readonly store: WebhookStore;
  readonly sent: Array<{ readonly target: string; readonly body: string }>;
  readonly accept: { value: boolean };
  readonly replaceAccounts: (accounts: ReadonlyArray<Account>) => Effect.Effect<void>;
}

const setup = Effect.fnUntraced(function* (sealing: CacheSealing = PLAINTEXT) {
  const accounts = yield* makeAccounts([MAIN, SAVINGS]);
  const sent: Array<{ target: string; body: string }> = [];
  const accept = { value: true };
  const target = (name: string, names: ReadonlyArray<string>): Target => {
    const sendDetailed = (body: string) =>
      Effect.sync(() => {
        sent.push({ target: name, body });
        return accept.value
          ? { ok: true, status: 204, error: null }
          : { ok: false, status: 500, error: "http_status" as const };
      });
    return { name, accounts: names, sendDetailed, send: (body) => Effect.map(sendDetailed(body), (result) => result.ok) };
  };
  const targets = [target("ledger", ["main"]), target("audit", ["main", "savings"])];
  const store = yield* makeWebhookStore();
  const tab = yield* makeSubscriptionsTab({ targets }).pipe(
    Effect.provideService(Accounts, accounts),
    Effect.provideService(AppConfig, AppConfig.of({ ...testConfig(), cache: { ...testConfig().cache, ...sealing } })),
  );
  return { tab, store, sent, accept, replaceAccounts: accounts.replace } satisfies Fixture;
});

const render = (fixture: Fixture, query: Record<string, string> = {}) =>
  fixture.tab.render("csrf-token", { query: new URLSearchParams(query), secondFactor: false });

const events = (fixture: Fixture, query: Record<string, string>) => {
  const page = fixture.tab.pages?.find((candidate) => candidate.path === "/admin/subscriptions/events");
  if (page === undefined) throw new Error("no events page");
  return page.render("csrf-token", { query: new URLSearchParams(query), secondFactor: false });
};

/** Runs a tab action as core does: its failure's message becomes the error message. */
const act = (fixture: Fixture, action: string, form: Record<string, string>) => {
  const found = fixture.tab.actions.find((candidate) => candidate.path === `/admin/subscriptions/${action}`);
  if (found === undefined) throw new Error(`no action ${action}`);
  return found
    .run(new URLSearchParams(form), context)
    .pipe(Effect.catch((error) => Effect.succeed<Flash>({ kind: "error", text: error.message })));
};

const formOf = (sub: Subscription) => ({ id: sub.id, revision: String(sub.revision) });

const fresh = (store: WebhookStore, sub: Subscription) =>
  Effect.map(store.list(), (all) => {
    const found = all.find((candidate) => candidate.id === sub.id);
    if (found === undefined) throw new Error(`${sub.id} is gone`);
    return found;
  });

/** Delivers every due event of `sub` once with `result`. */
const attempt = (store: WebhookStore, sub: Subscription, result: { ok: boolean; status: number | null; error: string | null }, now: number) =>
  Effect.gen(function* () {
    for (const delivery of yield* store.due(now, 1000)) {
      if (delivery.subscriptionId === sub.id) yield* store.finish(delivery, result, now);
    }
  });

const db = memoryDatabase(SERVER_MIGRATIONS);

describe("subscriptions tab: list", () => {
  it.effect("shows account, destination name, filter, state, counts and creation time, escaped", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const filter: Filter = { direction: "credit", counterpartyNameContains: "<script>alert(1)</script>" };
      const sub = yield* fixture.store.create(MAIN, "ledger", filter, true, T0);
      yield* fixture.store.ingest(sub, [{ id: 1, body: payloadOf(sub, 1) }, { id: 2, body: null }], T0);
      const view = yield* render(fixture);
      assert.isUndefined(view.error);
      const html = view.body;
      expect(html).toContain(`<code>${sub.id}</code>`);
      expect(html).toContain("main");
      expect(html).toContain("<strong>ledger</strong>");
      expect(html).toContain("direction: <code>credit</code>");
      expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
      expect(html).not.toContain("<script>");
      expect(html).toContain("<strong>enabled</strong>");
      expect(html).toContain("1 pending, 0 dead");
      expect(html).toContain("2025-06-15 15:06 UTC");
      expect(html).toContain('action="/admin/subscriptions/pause"');
      expect(html).toContain('action="/admin/subscriptions/test"');
      expect(html).toContain(`name="revision" value="${sub.revision}"`);
      expect(html).toContain(`href="/admin/subscriptions/events?id=${sub.id}"`);
      // A destructive action needs its confirmation box.
      expect(html).toMatch(/action="\/admin\/subscriptions\/delete">.*name="confirm" value="yes" required/s);
      expect(html).not.toMatch(/https?:\/\//);
    }).pipe(Effect.provide(db)),
  );

  it.effect("marks a removed account or an unconfigured destination and offers no test", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      yield* fixture.store.create(SAVINGS, "ledger", {}, false, T0);
      const orphan = yield* fixture.store.create(SAVINGS, "audit", {}, true, T0);
      let html = (yield* render(fixture)).body;
      expect(html).toContain("not configured for this account");
      expect(html).toContain("every movement");
      expect(html).toContain('action="/admin/subscriptions/resume"');
      expect(html.match(/action="\/admin\/subscriptions\/test"/g)?.length).toBe(1);
      yield* fixture.replaceAccounts([MAIN]);
      html = (yield* render(fixture)).body;
      expect(html).toContain("removed or token replaced");
      expect(html).not.toContain('action="/admin/subscriptions/test"');
      const refused = yield* act(fixture, "test", formOf(orphan));
      expect(refused).toEqual({ kind: "error", text: `The account of ${orphan.id} was removed or its token replaced.` });
      expect(fixture.sent).toEqual([]);
    }).pipe(Effect.provide(db)),
  );

  it.effect("filters by account, destination and state, ignoring unknown values", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const a = yield* fixture.store.create(MAIN, "ledger", {}, true, T0);
      const b = yield* fixture.store.create(MAIN, "audit", {}, false, T0 + 1);
      const c = yield* fixture.store.create(SAVINGS, "audit", {}, true, T0 + 2);
      const shown = (html: string) => [a, b, c].filter((sub) => html.includes(`<code>${sub.id}</code>`)).map((sub) => sub.id);
      expect(shown((yield* render(fixture)).body)).toEqual([a.id, b.id, c.id]);
      expect(shown((yield* render(fixture, { account: SAVINGS.id })).body)).toEqual([c.id]);
      expect(shown((yield* render(fixture, { destination: "audit" })).body)).toEqual([b.id, c.id]);
      expect(shown((yield* render(fixture, { state: "paused" })).body)).toEqual([b.id]);
      expect(shown((yield* render(fixture, { state: "enabled", destination: "audit" })).body)).toEqual([c.id]);
      expect(shown((yield* render(fixture, { state: "failing" })).body)).toEqual([]);
      expect(shown((yield* render(fixture, { state: "bogus" })).body)).toEqual([a.id, b.id, c.id]);
      const html = (yield* render(fixture, { account: SAVINGS.id })).body;
      expect(html).toContain(`<option value="${SAVINGS.id}" selected>savings</option>`);
      expect((yield* render(fixture, { account: "acct_nobody" })).body).toContain("No subscriptions match.");
    }).pipe(Effect.provide(db)),
  );

  it.effect("pages the list, keeping the filters in the links", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      for (let i = 0; i < 55; i++) yield* fixture.store.create(MAIN, "ledger", {}, true, T0 + i);
      const first = (yield* render(fixture, { destination: "ledger" })).body;
      expect(first.match(/<tr>\n<td><code>whk_/g)?.length).toBe(50);
      expect(first).toContain('href="/admin/subscriptions?destination=ledger&amp;offset=50">Next</a>');
      expect(first).not.toContain(">Previous</a>");
      const second = (yield* render(fixture, { destination: "ledger", offset: "50" })).body;
      expect(second.match(/<tr>\n<td><code>whk_/g)?.length).toBe(5);
      expect(second).toContain('href="/admin/subscriptions?destination=ledger&amp;offset=0">Previous</a>');
      expect(second).not.toContain(">Next</a>");
      // A malformed offset shows the first page.
      expect((yield* render(fixture, { offset: "-3" })).body.match(/<tr>\n<td><code>whk_/g)?.length).toBe(50);
    }).pipe(Effect.provide(db)),
  );

  it.effect("shows a database failure without SQL", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DROP TABLE fio_webhook_subscriptions`;
      const view = yield* render(fixture);
      expect(view.status).toBe(500);
      expect(view.error).toEqual({ kind: "error", text: "The database failed to list the subscriptions." });
      expect(view.body).not.toMatch(/SELECT|fio_webhook/);
    }).pipe(Effect.provide(db)),
  );
});

describe("subscriptions tab: actions", () => {
  it.effect("pauses and resumes, refusing a stale form", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const sub = yield* fixture.store.create(MAIN, "ledger", {}, true, T0);
      expect((yield* act(fixture, "pause", formOf(sub))).kind).toBe("ok");
      const paused = yield* fresh(fixture.store, sub);
      assert.isFalse(paused.enabled);
      // The page that showed the old revision is stale now.
      expect(yield* act(fixture, "resume", formOf(sub))).toEqual({
        kind: "error",
        text: `Subscription ${sub.id} changed since the page was loaded. Review it and try again.`,
      });
      expect((yield* act(fixture, "pause", formOf(paused))).text).toBe(`Subscription ${sub.id} is already paused.`);
      expect((yield* act(fixture, "resume", formOf(paused))).kind).toBe("ok");
      assert.isTrue((yield* fresh(fixture.store, sub)).enabled);
      expect(yield* act(fixture, "pause", { id: "whk_missing", revision: "0" })).toEqual({
        kind: "error",
        text: "The subscription no longer exists.",
      });
    }).pipe(Effect.provide(db)),
  );

  it.effect("sends a synthetic test now, even while paused, without recording it", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const sub = yield* fixture.store.create(MAIN, "ledger", {}, false, T0);
      const ok = yield* act(fixture, "test", formOf(sub));
      expect(ok).toEqual({ kind: "ok", text: `“ledger” accepted a test payload for ${sub.id}.` });
      expect(fixture.sent.map((entry) => entry.target)).toEqual(["ledger"]);
      const body = JSON.parse(fixture.sent[0]?.body ?? "{}") as { test?: boolean; subscriptionId?: string };
      expect(body.test).toBe(true);
      expect(body.subscriptionId).toBe(sub.id);
      expect(yield* fixture.store.history(sub, 10, 0)).toEqual([]);
      fixture.accept.value = false;
      expect((yield* act(fixture, "test", formOf(sub))).kind).toBe("error");
      // A destination not configured for the account is never called.
      const unconfigured = yield* fixture.store.create(SAVINGS, "ledger", {}, true, T0);
      expect(yield* act(fixture, "test", formOf(unconfigured))).toEqual({
        kind: "error",
        text: "The destination “ledger” is not configured for “savings”.",
      });
      expect(fixture.sent.length).toBe(2);
    }).pipe(Effect.provide(db)),
  );

  it.effect("deletes only when confirmed and current", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const sub = yield* fixture.store.create(MAIN, "ledger", {}, true, T0);
      expect(yield* act(fixture, "delete", formOf(sub))).toEqual({ kind: "error", text: "Tick the box to confirm the deletion." });
      expect((yield* fixture.store.list()).length).toBe(1);
      yield* act(fixture, "pause", formOf(sub));
      expect((yield* act(fixture, "delete", { ...formOf(sub), confirm: "yes" })).kind).toBe("error");
      expect((yield* fixture.store.list()).length).toBe(1);
      const current = yield* fresh(fixture.store, sub);
      expect(yield* act(fixture, "delete", { ...formOf(current), confirm: "yes" })).toEqual({
        kind: "ok",
        text: `Deleted ${sub.id} and its event history.`,
      });
      expect(yield* fixture.store.list()).toEqual([]);
    }).pipe(Effect.provide(db)),
  );
});

describe("subscriptions tab: event history", () => {
  it.effect("shows payloads, timestamps, HTTP statuses and retries, and redelivers", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const sub = yield* fixture.store.create(MAIN, "ledger", {}, true, T0);
      yield* fixture.store.ingest(
        sub,
        [
          { id: 11, body: payloadOf(sub, 11, "<b>rent</b>") },
          { id: 12, body: payloadOf(sub, 12) },
          { id: 13, body: payloadOf(sub, 13) },
          { id: 14, body: null },
        ],
        T0,
      );
      // 11 and 12 fail until dead, 13 then succeeds after one failure.
      let now = T0;
      for (let i = 0; i < MAX_ATTEMPTS; i++) {
        now += 24 * 3_600_000;
        yield* attempt(fixture.store, sub, { ok: false, status: 503, error: "http_status" }, now);
        if (i === 0) {
          const [d13] = (yield* fixture.store.due(now + 1e9, 100)).filter((d) => d.subscriptionId === sub.id && d.id === 13);
          if (d13) yield* fixture.store.finish(d13, { ok: true, status: 204, error: null }, now + 1);
        }
      }
      const page = yield* events(fixture, { id: sub.id });
      assert.isUndefined(page.error);
      const html = page.body;
      expect(html).toContain(`Events of <code>${sub.id}</code>`);
      expect(html).toContain("&lt;b&gt;rent&lt;/b&gt;");
      expect(html).not.toContain("<b>rent</b>");
      expect(html).toContain(`&quot;deliveryId&quot;: &quot;${sub.id}:11&quot;`);
      expect(html).toContain("<strong>dead</strong>");
      expect(html).toContain("<strong>delivered</strong>");
      expect(html).toContain("HTTP 503 (http_status)");
      expect(html).toContain("HTTP 204");
      expect(html.match(/HTTP 503/g)?.length).toBe(2 * MAX_ATTEMPTS + 1);
      // The non-matching movement is no event.
      expect(html).not.toContain("<code>14</code>");
      expect(html.match(/action="\/admin\/subscriptions\/redeliver"/g)?.length).toBe(3);

      const dead = yield* fresh(fixture.store, sub);
      expect(dead.dead).toBe(2);
      expect(yield* act(fixture, "redeliver", { ...formOf(dead), event: "11" })).toEqual({
        kind: "ok",
        text: `Queued event 11 of ${sub.id} for delivery again.`,
      });
      const [requeued] = (yield* fixture.store.history(sub, 10, 0)).filter((event) => event.id === 11);
      expect(requeued?.state).toBe("pending");
      now += 1000;
      yield* attempt(fixture.store, sub, { ok: true, status: 200, error: null }, now);
      const after = (yield* events(fixture, { id: sub.id })).body;
      expect(after).toContain("HTTP 200 <span class=\"muted\">manual redelivery</span>");
      // A pending event is not offered for redelivery, and a bogus event id is refused.
      const current = yield* fresh(fixture.store, sub);
      expect((yield* act(fixture, "redeliver", { ...formOf(current), event: "999" })).kind).toBe("error");
      expect(yield* act(fixture, "redeliver", { ...formOf(current), event: "x" })).toEqual({ kind: "error", text: "No such event." });
    }).pipe(Effect.provide(db)),
  );

  it.effect("refuses redelivery while paused and shows a pending event's next attempt", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const sub = yield* fixture.store.create(MAIN, "ledger", {}, true, T0);
      yield* fixture.store.ingest(sub, [{ id: 5, body: payloadOf(sub, 5) }], T0);
      yield* attempt(fixture.store, sub, { ok: false, status: null, error: "timeout" }, T0 + 1000);
      expect((yield* events(fixture, { id: sub.id })).body).toMatch(/next attempt \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/);
      expect((yield* events(fixture, { id: sub.id })).body).toContain("no HTTP status (timeout)");
      yield* attempt(fixture.store, sub, { ok: true, status: 200, error: null }, T0 + 1e9);
      yield* act(fixture, "pause", formOf(sub));
      const paused = yield* fresh(fixture.store, sub);
      const html = (yield* events(fixture, { id: sub.id })).body;
      expect(html).toContain("Resume the subscription to redeliver.");
      expect(html).not.toContain('action="/admin/subscriptions/redeliver"');
      expect(yield* act(fixture, "redeliver", { ...formOf(paused), event: "5" })).toEqual({
        kind: "error",
        text: `Resume ${sub.id} before redelivering its events.`,
      });
    }).pipe(Effect.provide(db)),
  );

  it.effect("pages the history and answers 404 for an unknown subscription", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const sub = yield* fixture.store.create(MAIN, "ledger", {}, true, T0);
      yield* fixture.store.ingest(
        sub,
        Array.from({ length: 30 }, (_, i) => ({ id: i + 1, body: payloadOf(sub, i + 1) })),
        T0,
      );
      const first = (yield* events(fixture, { id: sub.id })).body;
      expect(first.match(/<tr>\n<td><code>\d+<\/code><\/td>/g)?.length).toBe(25);
      expect(first).toContain(`href="/admin/subscriptions/events?id=${sub.id}&amp;offset=25">Older events</a>`);
      const second = (yield* events(fixture, { id: sub.id, offset: "25" })).body;
      expect(second.match(/<tr>\n<td><code>\d+<\/code><\/td>/g)?.length).toBe(5);
      expect(second).toContain(`href="/admin/subscriptions/events?id=${sub.id}">Newer events</a>`);
      const missing = yield* events(fixture, { id: "whk_<x>" });
      expect(missing.status).toBe(404);
      expect(missing.body).not.toContain("whk_<x>");
    }).pipe(Effect.provide(db)),
  );

  it.effect("opens sealed payloads with the data key and says when one cannot be opened", () =>
    Effect.gen(function* () {
      const fixture = yield* setup({ encrypt: true, dataKey: KEY });
      const sub = yield* fixture.store.create(MAIN, "ledger", {}, true, T0);
      const seal = (key: typeof KEY, id: number) => sealValue(key, "webhook_deliveries", "body", sub.id, id, payloadOf(sub, id, `note ${id}`));
      yield* fixture.store.ingest(
        sub,
        [
          { id: 1, body: yield* seal(KEY, 1) },
          { id: 2, body: yield* seal(OTHER_KEY, 2) },
        ],
        T0,
      );
      const html = (yield* events(fixture, { id: sub.id })).body;
      expect(html).toContain("note 1");
      expect(html).not.toContain("note 2");
      expect(html).toContain("The payload cannot be opened");
      expect(html).not.toContain("v1.");
    }).pipe(Effect.provide(db)),
  );
});

// Through the real admin server: sign-in, CSRF and the nav.
describe("subscriptions tab in the admin UI", () => {
  vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });
  let harness: InProcessHarness;
  beforeEach(async () => {
    harness = await startOAuth();
  });
  afterEach(async () => {
    await harness.close();
  });

  const COOKIE = "__Secure-fio-mcp-admin";
  const session = async () => {
    let cookie = "";
    let csrf = "";
    const absorb = (response: Response) => {
      for (const header of response.headers.getSetCookie()) {
        const [pair = ""] = header.split(";");
        if (pair.startsWith(`${COOKIE}=`)) cookie = pair;
      }
      return response;
    };
    const get = async (path: string) => {
      const response = absorb(await harness.fetch(new URL(path, PUBLIC_URL), { headers: { cookie } }));
      const html = await response.text();
      csrf = /name="csrf" value="([^"]*)"/.exec(html)?.[1] ?? csrf;
      return { response, html };
    };
    const post = async (path: string, form: Record<string, string>, withCsrf = true) =>
      absorb(
        await harness.fetch(new URL(path, PUBLIC_URL), {
          method: "POST",
          headers: { cookie, origin: PUBLIC_URL, "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ ...form, ...(withCsrf ? { csrf } : {}) }),
        }),
      );
    await get("/admin/login");
    expect((await post("/admin/login", { password: PASSWORD })).status).toBe(303);
    await get("/admin");
    return { get, post };
  };

  vitest("needs a signed-in session and a CSRF token, and lists the subscriptions", async () => {
    const anonymous = await harness.fetch(`${PUBLIC_URL}/admin/subscriptions`);
    expect(anonymous.status).toBe(303);
    expect(anonymous.headers.get("location")).toBe("/admin/login");
    const admin = await session();
    const [main] = await harness.accounts().list.pipe(Effect.runPromise);
    if (main === undefined) throw new Error("no account");
    const sub = await harness.sql(Effect.flatMap(makeWebhookStore(), (store) => store.create(main, "ledger", {}, true, T0)));

    const page = await admin.get("/admin/subscriptions");
    expect(page.response.status).toBe(200);
    expect(page.html).toContain('<span aria-current="page">Subscriptions</span>');
    expect(page.html).toContain(`<code>${sub.id}</code>`);
    // No destinations are configured here.
    expect(page.html).toContain("not configured for this account");

    const form = { id: sub.id, revision: String(sub.revision) };
    expect((await admin.post("/admin/subscriptions/pause", form, false)).status).toBe(403);
    const paused = await admin.post("/admin/subscriptions/pause", form);
    expect(paused.status).toBe(303);
    expect(paused.headers.get("location")).toBe("/admin/subscriptions");
    expect((await admin.get("/admin/subscriptions")).html).toContain(`Paused ${sub.id}.`);

    const history = await admin.get(`/admin/subscriptions/events?id=${sub.id}`);
    expect(history.response.status).toBe(200);
    expect(history.html).toContain('<span aria-current="page">Subscriptions</span>');
    expect(history.html).toContain("No events.");
  });
});
