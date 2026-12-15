import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Effect } from "effect";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { nodeEndpointTransport } from "../src/webhooks/endpoint.js";
import { makeWebhookStore } from "../src/webhooks/store.js";
import { makeWorker } from "../src/webhooks/worker.js";
import { DATA_KEY, type InProcessHarness, RESOURCE, startOAuth, tokensFor } from "./support/oauth.js";

let server: InProcessHarness;
const clients: Client[] = [];
beforeEach(async () => {
  server = await startOAuth({ includeWebhooks: true });
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const client of clients.splice(0)) await client.close();
  await server.close();
});

async function connect(webhooks = true) {
  const { access } = await tokensFor(server, { webhooks, accounts: ["main"] });
  const client = new Client({ name: "test", version: "0" });
  clients.push(client);
  await client.connect(
    new StreamableHTTPClientTransport(new URL(RESOURCE), {
      fetch: (url, init) => server.fetch(url, init),
      requestInit: { headers: { authorization: `Bearer ${access}` } },
    }),
  );
  return client;
}
const endpoint = {
  url: "https://hooks.example.org/private-path",
  signingSecret: `whsec_${Buffer.alloc(32, 9).toString("base64")}`,
  bearerToken: "private-bearer",
};
const create = "create_transaction_subscription";
const list = "list_transaction_subscriptions";
const update = "update_transaction_subscription";
const testTool = "test_transaction_subscription";
const call = (client: Client, name: string, args: Record<string, unknown> = {}) =>
  client.callTool({ name, arguments: { account: "main", ...args } });

it("accepts an encrypted destination without target config, isolates grants and stops on revocation", async () => {
  const read = await connect(false);
  expect((await read.listTools()).tools.map((t) => t.name)).not.toContain(create);
  expect((await call(read, create, { endpoint })).isError).toBe(true);
  const a = await connect();
  const b = await connect();
  expect((await a.listTools()).tools.map((t) => t.name)).toContain(create);
  const created = await call(a, create, { endpoint, filter: { direction: "credit" } });
  expect(created.isError).not.toBe(true);
  const store = await server.sql(makeWebhookStore());
  const [sub] = await server.sql(store.list());
  expect(sub?.sealed).toMatch(/^v1\./);
  const id = sub!.id;
  const listed = await call(a, list);
  expect(JSON.stringify(listed)).toContain(id);
  expect(JSON.stringify(await call(b, list))).not.toContain(id);
  expect((await call(b, update, { id, enabled: false })).isError).toBe(true);
  expect((await call(b, testTool, { id })).isError).toBe(true);
  const request = vi.spyOn(nodeEndpointTransport, "request").mockImplementation(() => {
    throw new Error("offline");
  });
  await call(a, testTool, { id });
  expect(request).toHaveBeenCalledOnce();
  const now = server.clock.currentTimeMillisUnsafe();
  await server.sql(store.ingest(sub!, [{ id: 123, body: JSON.stringify({ deliveryId: `${id}:123` }) }], now));
  const worker = makeWorker(store, [], server.accounts(), { encrypt: false, dataKey: DATA_KEY });
  const deliver = Effect.all(worker.dispatchers);
  await server.sql(deliver);
  expect(request).toHaveBeenCalledTimes(2);
  expect(request.mock.calls[1]?.[0].headers).toMatchObject({
    authorization: "Bearer private-bearer",
    "webhook-id": `${id}:123`,
    "webhook-signature": expect.stringMatching(/^v1,/),
  });
  expect((await call(a, update, { id, endpoint: { ...endpoint, url: "https://elsewhere.example.org" } })).isError).toBe(
    true,
  );
  expect((await call(a, update, { id, endpoint: { ...endpoint, bearerToken: "rotated" } })).isError).not.toBe(true);
  server.clock.advance(31000);
  await server.sql(deliver);
  expect(request.mock.calls[2]?.[0].headers).toMatchObject({ authorization: "Bearer rotated" });
  await server.store((oauth) => oauth.revokeGrant(sub!.owner, now));
  server.clock.advance(61000);
  await server.sql(deliver);
  expect(request).toHaveBeenCalledTimes(3);
  const publicData = JSON.stringify([created, listed, sub, server.logs]);
  for (const secret of ["private-path", endpoint.signingSecret, endpoint.bearerToken, sub!.sealed!]) {
    expect(JSON.stringify([created, listed, server.logs])).not.toContain(secret);
    if (secret !== sub!.sealed) expect(publicData).not.toContain(secret);
  }
});

it("rejects unsafe and malformed destination settings without reflecting the credentials", async () => {
  const client = await connect();
  for (const fields of [
    { url: "http://example.org" },
    { url: "https://localhost" },
    { signingSecret: "bad" },
    { bearerToken: "bad token" },
    { secretRef: "env:FOO" },
    { signingSecret: [endpoint.signingSecret] },
  ]) {
    const result = await call(client, create, { endpoint: { ...endpoint, ...fields } }).catch((error: Error) => ({
      isError: true,
      message: error.message,
    }));
    expect(result.isError).toBe(true);
    for (const secret of ["private-path", endpoint.signingSecret, endpoint.bearerToken])
      expect(JSON.stringify([result, server.logs])).not.toContain(secret);
  }
});

it("persists signatureScheme, applies it to deliveries and lets update rotate it without a new URL", async () => {
  const client = await connect();
  const created = await call(client, create, { endpoint: { ...endpoint, signatureScheme: "stripe" } });
  expect(created.isError).not.toBe(true);

  const store = await server.sql(makeWebhookStore());
  const [sub] = await server.sql(store.list());
  const id = sub!.id;
  const originalTarget = sub!.target;

  // The stored sealed blob must not expose the scheme as plaintext.
  expect(JSON.stringify(sub)).not.toContain("stripe");
  expect(JSON.stringify(sub)).not.toContain(endpoint.signingSecret);

  const request = vi.spyOn(nodeEndpointTransport, "request").mockImplementation(() => {
    throw new Error("offline");
  });

  const now = server.clock.currentTimeMillisUnsafe();
  await server.sql(store.ingest(sub!, [{ id: 7, body: JSON.stringify({ deliveryId: `${id}:7` }) }], now));
  const worker = makeWorker(store, [], server.accounts(), { encrypt: false, dataKey: DATA_KEY });
  await server.sql(Effect.all(worker.dispatchers));
  expect(request).toHaveBeenCalledOnce();
  expect(request.mock.calls[0]?.[0].headers).toMatchObject({
    authorization: "Bearer private-bearer",
    "webhook-id": `${id}:7`,
    "webhook-signature": expect.stringMatching(/^t=\d+,v1=[0-9a-f]{64}$/),
  });

  // Rotating the scheme on the same URL keeps the destination identity but changes the signature format.
  expect((await call(client, update, { id, endpoint: { ...endpoint, signatureScheme: "standard" } })).isError).not.toBe(
    true,
  );
  const [rotated] = await server.sql(store.list());
  expect(rotated?.target).toBe(originalTarget);
  server.clock.advance(31000);
  await server.sql(store.ingest(rotated!, [{ id: 8, body: JSON.stringify({ deliveryId: `${id}:8` }) }], now + 31000));
  await server.sql(Effect.all(worker.dispatchers));
  const lastHeaders = request.mock.calls.at(-1)?.[0].headers as Record<string, string> | undefined;
  expect(lastHeaders?.["webhook-signature"]).toMatch(/^v1,/);

  // An invalid signatureScheme is refused without reflecting the credentials.
  const rejected = await call(client, create, {
    endpoint: { ...endpoint, signatureScheme: "custom" },
  }).catch((error: Error) => ({ isError: true, message: error.message }));
  expect(rejected.isError).toBe(true);
  expect(JSON.stringify([rejected, server.logs])).not.toContain(endpoint.signingSecret);
});

it("yields after the first failed send per client endpoint without holding up another queue", async () => {
  const client = await connect();
  const store = await server.sql(makeWebhookStore());
  for (const host of ["slow", "other"]) {
    const created = await call(client, create, { endpoint: { ...endpoint, url: `https://${host}.example.org` } });
    expect(created.isError).not.toBe(true);
  }
  for (const sub of await server.sql(store.list())) {
    const events = [1, 2, 3].map((id) => ({ id, body: JSON.stringify({ deliveryId: `${sub.id}:${id}` }) }));
    await server.sql(store.ingest(sub, events, server.clock.currentTimeMillisUnsafe()));
  }
  const request = vi.spyOn(nodeEndpointTransport, "request").mockImplementation(() => {
    throw new Error("offline");
  });
  const worker = makeWorker(store, [], server.accounts(), { encrypt: false, dataKey: DATA_KEY });
  await server.sql(Effect.all(worker.dispatchers));
  expect(request.mock.calls.map(([options]) => options.hostname).sort()).toEqual(["other.example.org", "slow.example.org"]);
});
