import { createHmac } from "node:crypto";
import type { LookupAddress } from "node:dns";
import { EventEmitter } from "node:events";
import type { ClientRequest, IncomingMessage } from "node:http";
import { Agent, globalAgent, type RequestOptions } from "node:https";
import type { LookupFunction } from "node:net";
import { inspect } from "node:util";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Exit, Fiber, Logger, References } from "effect";
import { TestClock } from "effect/testing";
import {
  type Endpoint,
  type EndpointTransport,
  isPublicAddress,
  type LookupAll,
  makeEndpointTarget,
  pinnedLookup,
  signatureHeaders,
  validEndpoint,
} from "../src/webhooks/endpoint.js";
import { WEBHOOK_TIMEOUT_MS } from "../src/webhooks/targets.js";

// Standard Webhooks reference vector (standard-webhooks/standard-webhooks spec).
const SPEC_SECRET = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
const SPEC_ID = "msg_p5jXN8AQM9LWM0D4loKWxJek";
const SPEC_TIMESTAMP = 1614265330;
const SPEC_BODY = '{"test": 2432232314}';
const SPEC_SIGNATURE = "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=";

const SECRET = `whsec_${Buffer.alloc(32, 7).toString("base64")}`;
const BEARER = "bearer-Secret_value.123";
const URL_SECRET_PATH = "/hooks/p4th-s3cret?tok=query-s3cret";
const ENDPOINT: Endpoint = {
  url: `https://hooks.example.com:8443${URL_SECRET_PATH}`,
  signingSecret: SECRET,
  bearerToken: BEARER,
};
const SENSITIVE = ["hooks.example.com", "p4th-s3cret", "query-s3cret", SECRET, SECRET.slice(6), BEARER];

class FakeResponse extends EventEmitter {
  destroyed = false;
  constructor(readonly statusCode: number) {
    super();
  }
  destroy() {
    this.destroyed = true;
    return this;
  }
}

class FakeRequest extends EventEmitter {
  destroyed = false;
  written: Buffer | undefined;
  response: FakeResponse | undefined;
  constructor(
    readonly options: RequestOptions,
    readonly respond: (response: IncomingMessage) => void,
  ) {
    super();
  }
  end(chunk: Uint8Array) {
    this.written = Buffer.from(chunk);
    return this;
  }
  destroy() {
    this.destroyed = true;
    return this;
  }
  reply(status: number): FakeResponse {
    const response = new FakeResponse(status);
    this.response = response;
    this.respond(response as unknown as IncomingMessage);
    return response;
  }
}

type Behaviour = (request: FakeRequest) => void;

const makeTransport = (behaviour: Behaviour, lookup: LookupAll = publicDns) => {
  const requests: Array<FakeRequest> = [];
  const transport: EndpointTransport = {
    request: (options, onResponse) => {
      const request = new FakeRequest(options, onResponse);
      requests.push(request);
      behaviour(request);
      return request as unknown as ClientRequest;
    },
    lookup,
  };
  return { transport, requests };
};

const reply =
  (status: number): Behaviour =>
  (request) =>
    queueMicrotask(() => request.reply(status));

const hang: Behaviour = () => undefined;

const dnsAnswer =
  (answer: ReadonlyArray<LookupAddress>): LookupAll =>
  (_hostname, _options, callback) =>
    queueMicrotask(() => callback(null, answer));

const publicDns = dnsAnswer([
  { address: "93.184.215.14", family: 4 },
  { address: "2606:2800:21f:cb07:6820:80da:af6b:8b2c", family: 6 },
]);

const payload = (deliveryId = "dlv_01", extra: Record<string, unknown> = {}) =>
  JSON.stringify({ deliveryId, ...extra });

const runLookup = (lookup: LookupFunction, options: { all?: boolean; family?: number }) =>
  new Promise<{ error: Error | null; address: unknown; family: unknown }>((resolve) =>
    lookup("hooks.example.com", options, (error, address, family) => resolve({ error, address, family })),
  );

const captureLogs = <A, E>(effect: Effect.Effect<A, E>) => {
  const logs: Array<string> = [];
  const capture = Logger.make<unknown, void>((entry) => {
    logs.push(Logger.formatLogFmt.log(entry));
  });
  return effect.pipe(
    Effect.provide(Logger.layer([capture])),
    Effect.provideService(References.MinimumLogLevel, "All"),
    Effect.map((value) => ({ value, logs })),
  );
};

const assertNoSecrets = (text: string) => {
  for (const sensitive of SENSITIVE) assert.notInclude(text, sensitive);
};

describe("webhook endpoints", () => {
  describe("signatureHeaders", () => {
    it("refuses to sign with an invalid key or send a signing key as bearer", () => {
      assert.isUndefined(signatureHeaders("whsec_broken", "d", "{}", 1700000000));
      assert.isUndefined(signatureHeaders("whsec_broken", "d", "{}", 1700000000, "stripe"));
      assert.isFalse(validEndpoint({ ...ENDPOINT, bearerToken: ENDPOINT.signingSecret }));
    });
    it("matches the Standard Webhooks reference vector", () => {
      assert.deepStrictEqual(signatureHeaders(SPEC_SECRET, SPEC_ID, SPEC_BODY, SPEC_TIMESTAMP), {
        "webhook-id": SPEC_ID,
        "webhook-timestamp": String(SPEC_TIMESTAMP),
        "webhook-signature": SPEC_SIGNATURE,
      });
    });

    it("signs the UTF-8 bytes of the body", () => {
      const body = '{"deliveryId":"d","note":"Příliš žluťoučký kůň 💸"}';
      const key = Buffer.from(SECRET.slice(6), "base64");
      const expected = createHmac("sha256", key)
        .update(Buffer.concat([Buffer.from("d.1700000000."), Buffer.from(body, "utf8")]))
        .digest("base64");
      assert.strictEqual(signatureHeaders(SECRET, "d", body, 1700000000)?.["webhook-signature"], `v1,${expected}`);
    });

    it("emits the Stripe-compatible t=<ts>,v1=<hex> signature keyed with the raw whsec_ string", () => {
      const body = '{"deliveryId":"d","note":"Příliš žluťoučký kůň 💸"}';
      const expectedHex = createHmac("sha256", Buffer.from(SECRET, "utf8"))
        .update(Buffer.concat([Buffer.from("1700000000."), Buffer.from(body, "utf8")]))
        .digest("hex");
      const headers = signatureHeaders(SECRET, "d", body, 1700000000, "stripe");
      assert.deepStrictEqual(headers, {
        "webhook-id": "d",
        "webhook-timestamp": "1700000000",
        "webhook-signature": `t=1700000000,v1=${expectedHex}`,
      });
      assert.match(headers!["webhook-signature"]!, /^t=1700000000,v1=[0-9a-f]{64}$/);
    });

    it("stripe signature uses a different key (raw whsec_ string, not the base64 suffix)", () => {
      const body = '{"deliveryId":"d"}';
      const rawKeyMac = createHmac("sha256", Buffer.from(SECRET, "utf8"))
        .update(`1700000000.${body}`, "utf8")
        .digest("hex");
      const decodedKeyMac = createHmac("sha256", Buffer.from(SECRET.slice(6), "base64"))
        .update(`1700000000.${body}`, "utf8")
        .digest("hex");
      assert.notStrictEqual(rawKeyMac, decodedKeyMac);
      assert.strictEqual(
        signatureHeaders(SECRET, "d", body, 1700000000, "stripe")?.["webhook-signature"],
        `t=1700000000,v1=${rawKeyMac}`,
      );
    });
  });

  describe("validEndpoint", () => {
    it("accepts public https endpoints with and without a bearer token", () => {
      assert.isTrue(validEndpoint(ENDPOINT));
      assert.isTrue(validEndpoint({ url: "https://hooks.example.com/", signingSecret: SPEC_SECRET }));
      assert.isTrue(validEndpoint({ url: "https://hooks.example.com", signingSecret: SECRET, bearerToken: undefined }));
      assert.isTrue(validEndpoint({ url: "https://93.184.215.14/x", signingSecret: SECRET }));
      assert.isTrue(validEndpoint({ url: "https://[2606:2800:21f:cb07:6820:80da:af6b:8b2c]/x", signingSecret: SECRET }));
    });

    it("accepts a signatureScheme of standard or stripe but rejects others", () => {
      assert.isTrue(validEndpoint({ ...ENDPOINT, signatureScheme: "standard" }));
      assert.isTrue(validEndpoint({ ...ENDPOINT, signatureScheme: "stripe" }));
      assert.isTrue(validEndpoint({ ...ENDPOINT, signatureScheme: undefined }));
      for (const signatureScheme of ["", "Standard", "STRIPE", "v2", null, 1, {}, []]) {
        assert.isFalse(validEndpoint({ ...ENDPOINT, signatureScheme }), inspect(signatureScheme));
      }
    });

    it("rejects non-objects, extra keys and wrong types", () => {
      for (const value of [
        null,
        undefined,
        "https://hooks.example.com",
        [],
        [ENDPOINT.url, SECRET],
        { ...ENDPOINT, extra: 1 },
        { ...ENDPOINT, [Symbol("x")]: 1 },
        { url: ENDPOINT.url },
        { signingSecret: SECRET },
        { ...ENDPOINT, url: 1 },
        { ...ENDPOINT, signingSecret: null },
        { ...ENDPOINT, bearerToken: null },
        { ...ENDPOINT, bearerToken: 42 },
        Object.assign(Object.create({ inherited: true }), { url: ENDPOINT.url, signingSecret: SECRET }),
      ]) {
        assert.isFalse(validEndpoint(value), inspect(value));
      }
    });

    it("rejects URLs that are not exact public https", () => {
      for (const url of [
        "http://hooks.example.com/",
        "ftp://hooks.example.com/",
        "https://user:pass@hooks.example.com/",
        "https://user@hooks.example.com/",
        "https://hooks.example.com/#frag",
        "https://hooks.example.com/#",
        "https:///path",
        "https://hooks.example.com:/",
        "https://hooks.example.com:0/",
        "https://hooks.example.com/a b",
        " https://hooks.example.com/",
        "https://hooks.example.com/\n",
        "https://hooks.example.com\\@evil.example/",
        "//hooks.example.com/",
        `https://hooks.example.com/${"a".repeat(2048)}`,
        "https://localhost/",
        "https://LOCALHOST./",
        "https://api.localhost/",
        "https://127.0.0.1/",
        "https://0x7f.1/",
        "https://2130706433/",
        "https://10.1.2.3/",
        "https://172.16.0.1/",
        "https://192.168.1.1/",
        "https://169.254.169.254/latest/meta-data",
        "https://100.64.0.1/",
        "https://0.0.0.0/",
        "https://224.0.0.1/",
        "https://255.255.255.255/",
        "https://[::1]/",
        "https://[::]/",
        "https://[::ffff:127.0.0.1]/",
        "https://[::ffff:8.8.8.8]/",
        "https://[64:ff9b::7f00:1]/",
        "https://[fe80::1]/",
        "https://[fc00::1]/",
        "https://[fd12:3456::1]/",
        "https://[ff02::1]/",
        "https://[2001:db8::1]/",
        "https://[2002:7f00:1::1]/",
        "https://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/",
      ]) {
        assert.isFalse(validEndpoint({ url, signingSecret: SECRET }), url);
      }
    });

    it("rejects malformed signing secrets and bearer tokens", () => {
      for (const signingSecret of [
        "",
        "whsec_",
        SECRET.slice(6),
        `WHSEC_${SECRET.slice(6)}`,
        `whsec_${Buffer.alloc(16, 1).toString("base64")}`,
        `whsec_${Buffer.alloc(65, 1).toString("base64")}`,
        `whsec_${SECRET.slice(6)}!`,
        `whsec_${SECRET.slice(6).replace(/=+$/, "")}`,
        `whsec_${Buffer.alloc(32, 1).toString("base64url")}-_`,
        ` ${SECRET}`,
      ]) {
        assert.isFalse(validEndpoint({ url: ENDPOINT.url, signingSecret }), signingSecret);
      }
      for (const bearerToken of ["", "has space", "line\nbreak", "tab\t", "é", "x".repeat(4097)]) {
        assert.isFalse(validEndpoint({ ...ENDPOINT, bearerToken }), JSON.stringify(bearerToken));
      }
    });
  });

  describe("address policy", () => {
    it("allows only public unicast addresses", () => {
      for (const address of ["93.184.215.14", "8.8.8.8", "2606:4700::1111", "2a00:1450:4001:80b::200e"]) {
        assert.isTrue(isPublicAddress(address), address);
      }
      for (const address of [
        "127.0.0.1",
        "10.0.0.1",
        "172.31.255.255",
        "192.168.0.1",
        "169.254.1.1",
        "100.127.0.1",
        "198.18.0.1",
        "192.0.0.8",
        "0.1.2.3",
        "240.0.0.1",
        "::1",
        "::",
        "::ffff:127.0.0.1",
        "::ffff:7f00:1",
        "::ffff:8.8.8.8",
        "::127.0.0.1",
        "64:ff9b::a00:1",
        "fe80::1",
        "fe80::1%eth0",
        "fc00::1",
        "ff05::1",
        "2001:db8::1",
        "2002:a00:1::1",
        "2001::1",
        "3fff::1",
        "not-an-ip",
        "",
      ]) {
        assert.isFalse(isPublicAddress(address), address);
      }
    });

    it("pins validated DNS answers and rejects any answer with a non-public address", async () => {
      const lookup = pinnedLookup(publicDns);
      assert.deepStrictEqual(await runLookup(lookup, { all: true }), {
        error: null,
        address: [
          { address: "93.184.215.14", family: 4 },
          { address: "2606:2800:21f:cb07:6820:80da:af6b:8b2c", family: 6 },
        ],
        family: undefined,
      });
      assert.deepStrictEqual(await runLookup(lookup, {}), { error: null, address: "93.184.215.14", family: 4 });
      assert.deepStrictEqual(await runLookup(lookup, { family: 6 }), {
        error: null,
        address: "2606:2800:21f:cb07:6820:80da:af6b:8b2c",
        family: 6,
      });

      for (const answer of [
        [],
        [{ address: "127.0.0.1", family: 4 }],
        [{ address: "::ffff:169.254.169.254", family: 6 }],
        [
          { address: "93.184.215.14", family: 4 },
          { address: "10.0.0.1", family: 4 },
        ],
        [
          { address: "93.184.215.14", family: 4 },
          { address: "fd00::1", family: 6 },
        ],
      ]) {
        for (const options of [{ all: true }, {}]) {
          const result = await runLookup(pinnedLookup(dnsAnswer(answer)), options);
          assert.instanceOf(result.error, Error, JSON.stringify(answer));
          assert.notInclude(String(result.error), "hooks.example.com");
        }
      }
      const v4Only = await runLookup(pinnedLookup(dnsAnswer([{ address: "93.184.215.14", family: 4 }])), { family: 6 });
      assert.instanceOf(v4Only.error, Error);

      const failing: LookupAll = (_h, _o, callback) =>
        callback(Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" }), []);
      assert.instanceOf((await runLookup(pinnedLookup(failing), { all: true })).error, Error);
    });
  });

  describe("makeEndpointTarget", () => {
    it("exposes only name, the account and send functions", () => {
      const { transport } = makeTransport(reply(204));
      const target = makeEndpointTarget(ENDPOINT, "client-hook", "main", transport);
      assert.deepStrictEqual(Object.keys(target).sort(), ["accounts", "name", "send", "sendDetailed"]);
      assert.strictEqual(target.name, "client-hook");
      assert.deepStrictEqual(target.accounts, ["main"]);
      assert.isTrue(Object.isFrozen(target) && Object.isFrozen(target.accounts));
      assertNoSecrets(inspect(target, { depth: 10, showHidden: true }));
      assertNoSecrets(JSON.stringify(target));
    });

    it.effect("posts the exact signed bytes with Standard Webhooks, idempotency and bearer headers", () =>
      Effect.gen(function* () {
        const { transport, requests } = makeTransport(reply(204));
        const target = makeEndpointTarget(ENDPOINT, "client-hook", "main", transport);
        const body = payload("dlv_42", { note: "Žluťoučký kůň" });
        yield* TestClock.setTime(1_700_000_000_999);

        const result = yield* target.sendDetailed(body);
        assert.deepStrictEqual(result, { ok: true, status: 204, error: null });
        assert.strictEqual(requests.length, 1);
        const [request] = requests;
        const options = request!.options;
        assert.strictEqual(options.method, "POST");
        assert.strictEqual(options.protocol, "https:");
        assert.strictEqual(options.hostname, "hooks.example.com");
        assert.strictEqual(options.port, 8443);
        assert.strictEqual(options.path, URL_SECRET_PATH);
        assert.strictEqual(options.servername, "hooks.example.com");
        assert.strictEqual(options.rejectUnauthorized, true);
        assert.strictEqual(options.minVersion, "TLSv1.2");
        assert.strictEqual(options.insecureHTTPParser, false);
        assert.isNumber(options.maxHeaderSize);
        assert.instanceOf(options.agent, Agent);
        assert.notStrictEqual(options.agent, globalAgent);
        assert.isFunction(options.lookup);

        const bytes = Buffer.from(body, "utf8");
        assert.deepStrictEqual(request!.written, bytes);
        assert.deepStrictEqual(options.headers, {
          ...signatureHeaders(SECRET, "dlv_42", body, 1_700_000_000),
          "idempotency-key": "dlv_42",
          "content-type": "application/json",
          "content-length": String(bytes.length),
          "user-agent": "fio-mcp-webhooks/1",
          authorization: `Bearer ${BEARER}`,
        });
        const key = Buffer.from(SECRET.slice(6), "base64");
        const expected = createHmac("sha256", key)
          .update(Buffer.concat([Buffer.from("dlv_42.1700000000."), request!.written!]))
          .digest("base64");
        const headers = options.headers as Record<string, string>;
        assert.strictEqual(headers["webhook-signature"], `v1,${expected}`);
        assert.strictEqual(headers["webhook-id"], "dlv_42");
        assert.isTrue(request!.destroyed);
      }),
    );

    it.effect("routes connections through the pinned lookup", () =>
      Effect.gen(function* () {
        const { transport, requests } = makeTransport(reply(200), dnsAnswer([{ address: "10.0.0.5", family: 4 }]));
        yield* makeEndpointTarget(ENDPOINT, "client-hook", "main", transport).send(payload());
        const lookup = requests[0]!.options.lookup as LookupFunction;
        const result = yield* Effect.promise(() => runLookup(lookup, { all: true }));
        assert.instanceOf(result.error, Error);
      }),
    );

    it.effect("signs with Stripe t=<ts>,v1=<hex> when signatureScheme is stripe, preserving the exact body bytes", () =>
      Effect.gen(function* () {
        const { transport, requests } = makeTransport(reply(204));
        const stripeEndpoint: Endpoint = { ...ENDPOINT, signatureScheme: "stripe" };
        const target = makeEndpointTarget(stripeEndpoint, "client-hook", "main", transport);
        const body = payload("dlv_stripe", { note: "Žluťoučký kůň 💸" });
        yield* TestClock.setTime(1_700_000_000_500);

        const result = yield* target.sendDetailed(body);
        assert.deepStrictEqual(result, { ok: true, status: 204, error: null });
        assert.strictEqual(requests.length, 1);

        const bytes = Buffer.from(body, "utf8");
        const [request] = requests;
        assert.deepStrictEqual(request!.written, bytes);

        const headers = request!.options.headers as Record<string, string>;
        const expectedHex = createHmac("sha256", Buffer.from(SECRET, "utf8"))
          .update(Buffer.concat([Buffer.from("1700000000."), bytes]))
          .digest("hex");
        assert.strictEqual(headers["webhook-signature"], `t=1700000000,v1=${expectedHex}`);
        assert.strictEqual(headers["webhook-id"], "dlv_stripe");
        assert.strictEqual(headers["webhook-timestamp"], "1700000000");
        assert.strictEqual(headers["idempotency-key"], "dlv_stripe");
        assert.strictEqual(headers.authorization, `Bearer ${BEARER}`);
        assert.strictEqual(headers["content-length"], String(bytes.length));

        // Compare across schemes: same body and timestamp must yield different webhook-signature values.
        const standardHeaders = signatureHeaders(SECRET, "dlv_stripe", body, 1_700_000_000);
        assert.notStrictEqual(standardHeaders!["webhook-signature"], headers["webhook-signature"]);
        assert.match(standardHeaders!["webhook-signature"]!, /^v1,/);
      }),
    );

    it.effect("defaults to the standard scheme when signatureScheme is omitted or invalid", () =>
      Effect.gen(function* () {
        const { transport, requests } = makeTransport(reply(200));
        const target = makeEndpointTarget(ENDPOINT, "client-hook", "main", transport);
        yield* TestClock.setTime(1_700_000_000_000);
        assert.isTrue(yield* target.send(payload("dlv_std")));
        const headers = requests[0]!.options.headers as Record<string, string>;
        assert.match(headers["webhook-signature"]!, /^v1,/);

        // An invalid scheme on an unvalidated endpoint stops network access without leaking the URL.
        const { transport: badTransport, requests: badRequests } = makeTransport(reply(200));
        const badTarget = makeEndpointTarget(
          { ...ENDPOINT, signatureScheme: "xyz" } as unknown as Endpoint,
          "client-hook",
          "main",
          badTransport,
        );
        const bad = yield* badTarget.sendDetailed(payload("dlv_bad"));
        assert.deepStrictEqual(bad, { ok: false, status: null, error: "secret_unavailable" });
        assert.strictEqual(badRequests.length, 0);
      }),
    );

    it.effect("stripe scheme uses a fresh timestamp signature per attempt", () =>
      Effect.gen(function* () {
        const { transport, requests } = makeTransport(reply(200));
        const target = makeEndpointTarget({ ...ENDPOINT, signatureScheme: "stripe" }, "client-hook", "main", transport);
        const body = payload("dlv_retry_stripe");
        yield* TestClock.setTime(1_700_000_000_000);
        yield* target.send(body);
        yield* TestClock.setTime(1_700_000_030_000);
        yield* target.send(body);
        const [first, second] = requests.map((request) => request.options.headers as Record<string, string>);
        assert.strictEqual(first!["webhook-timestamp"], "1700000000");
        assert.strictEqual(second!["webhook-timestamp"], "1700000030");
        assert.match(first!["webhook-signature"]!, /^t=1700000000,v1=[0-9a-f]{64}$/);
        assert.match(second!["webhook-signature"]!, /^t=1700000030,v1=[0-9a-f]{64}$/);
        assert.notStrictEqual(first!["webhook-signature"], second!["webhook-signature"]);
      }),
    );

    it.effect("omits authorization without a bearer token and SNI for IP literals", () =>
      Effect.gen(function* () {
        const { transport, requests } = makeTransport(reply(200));
        const target = makeEndpointTarget(
          { url: "https://[2606:4700::1111]/in", signingSecret: SECRET },
          "client-hook",
          "main",
          transport,
        );
        assert.isTrue(yield* target.send(payload()));
        const options = requests[0]!.options;
        assert.strictEqual(options.hostname, "2606:4700::1111");
        assert.strictEqual(options.port, 443);
        assert.strictEqual(options.path, "/in");
        assert.isUndefined(options.servername);
        assert.notProperty(options.headers, "authorization");
      }),
    );

    it.effect("uses a fresh timestamp and signature on every attempt", () =>
      Effect.gen(function* () {
        const { transport, requests } = makeTransport(reply(200));
        const target = makeEndpointTarget(ENDPOINT, "client-hook", "main", transport);
        const body = payload("dlv_retry");
        yield* TestClock.setTime(1_700_000_000_000);
        yield* target.send(body);
        yield* TestClock.setTime(1_700_000_090_000);
        yield* target.send(body);
        const [first, second] = requests.map((request) => request.options.headers as Record<string, string>);
        assert.strictEqual(first!["webhook-timestamp"], "1700000000");
        assert.strictEqual(second!["webhook-timestamp"], "1700000090");
        assert.notStrictEqual(first!["webhook-signature"], second!["webhook-signature"]);
        assert.strictEqual(first!["webhook-id"], second!["webhook-id"]);
      }),
    );

    it.effect("rejects redirects and non-2xx statuses without reading the body", () =>
      Effect.gen(function* () {
        for (const [status, expected] of [
          [301, { ok: false, status: 301, error: "redirect_rejected" }],
          [307, { ok: false, status: 307, error: "redirect_rejected" }],
          [404, { ok: false, status: 404, error: "http_status" }],
          [500, { ok: false, status: 500, error: "http_status" }],
        ] as const) {
          const { transport, requests } = makeTransport(reply(status));
          const result = yield* makeEndpointTarget(ENDPOINT, "client-hook", "main", transport).sendDetailed(payload());
          assert.deepStrictEqual(result, expected);
          const response = requests[0]!.response;
          assert.isTrue(response!.destroyed);
          assert.isTrue(requests[0]!.destroyed);
          assert.strictEqual(response!.listenerCount("data"), 0);
        }
      }),
    );

    it.effect("fails closed on transport errors without leaking URL, secrets or raw errors", () =>
      Effect.gen(function* () {
        const { transport } = makeTransport((request) =>
          queueMicrotask(() =>
            request.emit("error", new Error(`connect ECONNREFUSED hooks.example.com ${SECRET} ${BEARER}`)),
          ),
        );
        const target = makeEndpointTarget(ENDPOINT, "client-hook", "main", transport);
        const { value, logs } = yield* captureLogs(target.sendDetailed(payload()));
        assert.deepStrictEqual(value, { ok: false, status: null, error: "transport_error" });
        assert.isNotEmpty(logs);
        assertNoSecrets(logs.join("\n"));
        assert.notInclude(logs.join("\n"), "ECONNREFUSED");
        assert.include(logs.join("\n"), "reason=transport_error");

        const throwing: EndpointTransport = {
          request: () => {
            throw new Error(`boom ${ENDPOINT.url}`);
          },
          lookup: publicDns,
        };
        const thrown = yield* captureLogs(makeEndpointTarget(ENDPOINT, "x", "main", throwing).sendDetailed(payload()));
        assert.deepStrictEqual(thrown.value, { ok: false, status: null, error: "transport_error" });
        assertNoSecrets(thrown.logs.join("\n"));
      }),
    );

    it.effect("rejects invalid payloads and invalid endpoints without network access", () =>
      Effect.gen(function* () {
        const { transport, requests } = makeTransport(reply(200));
        const target = makeEndpointTarget(ENDPOINT, "client-hook", "main", transport);
        for (const body of [
          "not json",
          "[]",
          "{}",
          JSON.stringify({ deliveryId: 1 }),
          JSON.stringify({ deliveryId: "has space" }),
          JSON.stringify({ deliveryId: "x".repeat(257) }),
        ]) {
          assert.deepStrictEqual(yield* target.sendDetailed(body), {
            ok: false,
            status: null,
            error: "invalid_payload",
          });
        }
        const badUrl = makeEndpointTarget({ ...ENDPOINT, url: "https://127.0.0.1/" }, "x", "main", transport);
        assert.deepStrictEqual(yield* badUrl.sendDetailed(payload()), {
          ok: false,
          status: null,
          error: "transport_error",
        });
        const badSecret = makeEndpointTarget({ ...ENDPOINT, signingSecret: "whsec_short" }, "x", "main", transport);
        assert.deepStrictEqual(yield* badSecret.sendDetailed(payload()), {
          ok: false,
          status: null,
          error: "secret_unavailable",
        });
        const badBearer = makeEndpointTarget({ ...ENDPOINT, bearerToken: "a\r\nb" }, "x", "main", transport);
        assert.deepStrictEqual(yield* badBearer.sendDetailed(payload()), {
          ok: false,
          status: null,
          error: "secret_unavailable",
        });
        assert.strictEqual(requests.length, 0);
      }),
    );

    it.effect("enforces the hard timeout and destroys the in-flight request", () =>
      Effect.gen(function* () {
        const { transport, requests } = makeTransport(hang);
        const target = makeEndpointTarget(ENDPOINT, "client-hook", "main", transport);
        const fiber = yield* Effect.forkChild(target.sendDetailed(payload()));
        yield* TestClock.adjust(WEBHOOK_TIMEOUT_MS - 1);
        assert.isFalse(requests[0]!.destroyed);
        yield* TestClock.adjust(1);
        assert.deepStrictEqual(yield* Fiber.join(fiber), { ok: false, status: null, error: "timeout" });
        assert.isTrue(requests[0]!.destroyed);
      }),
    );

    it.effect("times out while DNS is still pending", () =>
      Effect.gen(function* () {
        const stuckDns: LookupAll = () => undefined;
        const { transport, requests } = makeTransport((request) => {
          (request.options.lookup as LookupFunction)("hooks.example.com", { all: true }, () => {
            request.reply(200);
          });
        }, stuckDns);
        const fiber = yield* Effect.forkChild(
          makeEndpointTarget(ENDPOINT, "client-hook", "main", transport).sendDetailed(payload()),
        );
        yield* TestClock.adjust(WEBHOOK_TIMEOUT_MS);
        assert.deepStrictEqual(yield* Fiber.join(fiber), { ok: false, status: null, error: "timeout" });
        assert.isTrue(requests[0]!.destroyed);
      }),
    );

    it.effect("destroys the request and propagates external interruption", () =>
      Effect.gen(function* () {
        const { transport, requests } = makeTransport(hang);
        const fiber = yield* Effect.forkChild(
          makeEndpointTarget(ENDPOINT, "client-hook", "main", transport).sendDetailed(payload()),
        );
        yield* Effect.yieldNow;
        yield* Fiber.interrupt(fiber);
        const exit = yield* Fiber.await(fiber);
        assert.isTrue(Exit.hasInterrupts(exit));
        assert.isTrue(requests[0]!.destroyed);
      }),
    );

    it.effect("ignores late events after settling", () =>
      Effect.gen(function* () {
        const { transport, requests } = makeTransport(reply(200));
        const target = makeEndpointTarget(ENDPOINT, "client-hook", "main", transport);
        assert.isTrue(yield* target.send(payload()));
        requests[0]!.emit("error", new Error("late"));
        requests[0]!.reply(500);
      }),
    );
  });
});
