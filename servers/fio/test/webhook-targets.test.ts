import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { assert, describe, it } from "@effect/vitest";
import { ConfigProvider, Effect, Exit, Fiber, type FileSystem, Layer, Logger, Redacted, Ref, References } from "effect";
import { FetchHttpClient, HttpClient, HttpClientError, type HttpClientRequest, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { Accounts, makeAccounts, toAccount } from "../src/accounts.js";
import { ConfigError } from "../src/errors.js";
import {
  type DeliveryResult,
  loadTargets,
  type Target,
  WEBHOOK_TARGETS_VAR,
  WEBHOOK_TIMEOUT_MS,
} from "../src/webhooks/targets.js";
import { PAY_TOKEN, READ_TOKEN } from "./fixtures.js";

interface CapturedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body: string;
  readonly aborted: { value: boolean };
}

type MockReply =
  | {
      readonly status?: number;
      readonly headers?: Readonly<Record<string, string>>;
      readonly body?: string | Uint8Array | null;
      readonly response?: Response;
      readonly delayMs?: number;
    }
  | {
      readonly transportError: string;
      readonly description?: string;
      readonly delayMs?: number;
    }
  | {
      readonly defect: string;
    };

const UTF8 = new TextDecoder();

const requestBodyText = (request: HttpClientRequest.HttpClientRequest): string => {
  if (request.body._tag === "Uint8Array") return UTF8.decode(request.body.body);
  return "";
};

const makeMockHttp = (replies: ReadonlyArray<MockReply> = []) =>
  Effect.gen(function* () {
    const queue = yield* Ref.make<ReadonlyArray<MockReply>>(replies);
    const handler = yield* Ref.make<((request: CapturedRequest) => MockReply | Effect.Effect<MockReply>) | undefined>(
      undefined,
    );
    const requests = yield* Ref.make<ReadonlyArray<CapturedRequest>>([]);

    const client = HttpClient.make((request, url, signal) =>
      Effect.gen(function* () {
        const aborted = { value: signal.aborted };
        signal.addEventListener("abort", () => {
          aborted.value = true;
        });
        const captured: CapturedRequest = {
          method: request.method,
          url: url.href,
          headers: { ...request.headers },
          body: requestBodyText(request),
          aborted,
        };
        yield* Ref.update(requests, (all) => [...all, captured]);

        const queued = yield* Ref.modify(queue, ([head, ...rest]): [MockReply | undefined, ReadonlyArray<MockReply>] =>
          head === undefined ? [undefined, []] : [head, rest],
        );
        const fn = yield* Ref.get(handler);
        let reply: MockReply | Effect.Effect<MockReply>;
        if (queued !== undefined) reply = queued;
        else if (fn !== undefined) reply = fn(captured);
        else reply = { status: 200 };
        const resolved = Effect.isEffect(reply) ? yield* reply : reply;

        if ("defect" in resolved) {
          return yield* Effect.die(resolved.defect);
        }
        if (resolved.delayMs !== undefined && resolved.delayMs > 0) {
          yield* Effect.sleep(resolved.delayMs);
        }
        if ("transportError" in resolved) {
          return yield* new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({
              request,
              cause: new Error(resolved.transportError),
              ...(resolved.description === undefined ? {} : { description: resolved.description }),
            }),
          });
        }
        if (resolved.response !== undefined) {
          return HttpClientResponse.fromWeb(request, resolved.response);
        }
        const status = resolved.status ?? 200;
        const body = status === 204 || status === 205 || status === 304 ? null : (resolved.body ?? "");
        return HttpClientResponse.fromWeb(request, new Response(body, { status, headers: resolved.headers }));
      }),
    );

    return {
      layer: Layer.succeed(HttpClient.HttpClient, client),
      requests: Ref.get(requests),
      enqueue: (...more: ReadonlyArray<MockReply>) => Ref.update(queue, (current) => [...current, ...more]),
      handle: (next: (request: CapturedRequest) => MockReply | Effect.Effect<MockReply>) => Ref.set(handler, next),
    };
  });

const makeAccountsLayer = (names: ReadonlyArray<string> = ["Business", "Savings"]) =>
  Layer.effect(
    Accounts,
    makeAccounts(
      names.map((name, index) =>
        toAccount(
          {
            name,
            token: Redacted.make(index % 2 === 0 ? READ_TOKEN : PAY_TOKEN),
            accountNumber: undefined,
            currency: undefined,
          },
          `env:${index}`,
        ),
      ),
    ),
  );

const makeDynamicConfigProvider = (env: Record<string, string | undefined>) =>
  ConfigProvider.make((path) => {
    const key = path.map(String).join("_");
    const configured = Object.hasOwn(env, key) ? env[key] : undefined;
    const value = key === "TEST_SIGNING" ? `whsec_${Buffer.alloc(32, 7).toString("base64")}` : configured;
    return Effect.succeed(value === undefined || value === "" ? undefined : ConfigProvider.makeValue(value));
  });

const loadWith = (
  env: Record<string, string | undefined>,
  options: {
    readonly accounts?: ReadonlyArray<string>;
    readonly httpLayer?: Layer.Layer<HttpClient.HttpClient>;
    readonly fsLayer?: Layer.Layer<FileSystem.FileSystem>;
  } = {},
) =>
  Effect.gen(function* () {
    const mockHttp = options.httpLayer === undefined ? yield* makeMockHttp() : undefined;
    const httpLayer = options.httpLayer ?? mockHttp!.layer;
    const fsLayer = options.fsLayer ?? NodeFileSystem.layer;
    const targets = yield* loadTargets.pipe(
      Effect.provide(
        Layer.mergeAll(
          ConfigProvider.layer(makeDynamicConfigProvider(env)),
          makeAccountsLayer(options.accounts),
          fsLayer,
          httpLayer,
        ),
      ),
    );
    return { targets, mockHttp };
  });

const loadConfigError = (env: Record<string, string | undefined>, accounts?: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(loadWith(env, accounts === undefined ? {} : { accounts }));
    assert.instanceOf(error, ConfigError);
    return error.message;
  });

const withLogs = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const logs: Array<string> = [];
    const capture = Logger.make<unknown, void>((entry) => {
      logs.push(Logger.formatLogFmt.log(entry));
    });
    const result = yield* effect.pipe(
      Effect.provide(Logger.layer([capture])),
      Effect.provideService(References.MinimumLogLevel, "All"),
    );
    return { result, logs };
  });

const makeTempDir = () => mkdtempSync(join(tmpdir(), "fio-webhook-targets-"));

const PAYLOAD = JSON.stringify({
  subscriptionId: "sub_1",
  account: "Business",
  deliveryId: "sub_1:1148734530",
  test: false,
  transaction: { id: 1148734530, amount: 42.5 },
});

describe("webhook targets", () => {
  describe("configuration parsing and validation", () => {
    it.effect("returns an empty array when unset, blank, or explicitly []", () =>
      Effect.gen(function* () {
        assert.deepStrictEqual((yield* loadWith({}, { accounts: [] })).targets, []);
        assert.deepStrictEqual((yield* loadWith({ [WEBHOOK_TARGETS_VAR]: "   " }, { accounts: [] })).targets, []);
        assert.deepStrictEqual((yield* loadWith({ [WEBHOOK_TARGETS_VAR]: "[]" }, { accounts: [] })).targets, []);
      }),
    );

    it.effect("parses valid targets and trims target names without reading secrets at load time", () =>
      Effect.gen(function* () {
        const missingFile = "/nonexistent/fio-webhook-secret-not-read-at-load-time";
        const { targets } = yield* loadWith({
          [WEBHOOK_TARGETS_VAR]: JSON.stringify([
            {
              name: "  Accounting  ",
              url: "https://hooks.example.test/v1/fio?source=prod",
              signingSecretRef: "env:TEST_SIGNING",
              secretRef: "env:UNSET_AT_LOAD_TIME",
              accounts: ["Business"],
            },
            {
              name: "Audit",
              url: "https://[2001:db8::1]:8443/hook",
              signingSecretRef: "env:TEST_SIGNING",
              secretRef: `file:${missingFile}`,
              accounts: ["Business", "Savings"],
            },
          ]),
        });
        assert.lengthOf(targets, 2);
        assert.strictEqual(targets[0]?.name, "Accounting");
        assert.deepStrictEqual(targets[0]?.accounts, ["Business"]);
        assert.strictEqual(targets[1]?.name, "Audit");
        assert.deepStrictEqual(targets[1]?.accounts, ["Business", "Savings"]);
      }),
    );

    it.effect("rejects invalid JSON, non-arrays, non-objects, and unknown fields without echoing values", () =>
      Effect.gen(function* () {
        const sentinel = "SUPER_SECRET_SENTINEL_12345";
        const badInputs = [
          `[{"name":"${sentinel}"`,
          JSON.stringify({ name: sentinel }),
          JSON.stringify(null),
          JSON.stringify(sentinel),
          JSON.stringify([null]),
          JSON.stringify([[]]),
          JSON.stringify([sentinel]),
          JSON.stringify([
            {
              name: "hook",
              url: "https://hooks.example.test/fio",
              signingSecretRef: "env:TEST_SIGNING",
              secretRef: "env:HOOK_SECRET",
              accounts: ["Business"],
              [sentinel]: true,
            },
          ]),
        ];
        for (const raw of badInputs) {
          const message = yield* loadConfigError({ [WEBHOOK_TARGETS_VAR]: raw });
          assert.include(message, WEBHOOK_TARGETS_VAR);
          assert.notInclude(message, sentinel);
        }
      }),
    );

    it.effect("requires a signing reference separate from the named target bearer", () =>
      Effect.gen(function* () {
        for (const signingSecretRef of [undefined, "env:HOOK_SECRET"]) {
          const target = {
            name: "hook",
            url: "https://hooks.example.test/fio",
            accounts: ["Business"],
            secretRef: "env:HOOK_SECRET",
            signingSecretRef,
          };
          const message = yield* loadConfigError({ [WEBHOOK_TARGETS_VAR]: JSON.stringify([target]) });
          assert.include(message, "signingSecretRef");
        }
      }),
    );

    it.effect("rejects invalid and duplicate target names without echoing them", () =>
      Effect.gen(function* () {
        const badNames: ReadonlyArray<unknown> = [
          "",
          "   ",
          "https://reserved.example.org#123",
          "a".repeat(65),
          "bad\nname",
          "bad\u200Bname",
          "\u202Ebad",
          "bad\u2028name",
          42,
        ];
        for (const name of badNames) {
          const message = yield* loadConfigError({
            [WEBHOOK_TARGETS_VAR]: JSON.stringify([
              {
                name,
                url: "https://hooks.example.test/fio",
                signingSecretRef: "env:TEST_SIGNING",
                secretRef: "env:S",
                accounts: ["Business"],
              },
            ]),
          });
          assert.include(message, `${WEBHOOK_TARGETS_VAR}[0].name`);
          if (typeof name === "string" && name.trim() !== "") assert.notInclude(message, name);
        }

        const duplicate = yield* loadConfigError({
          [WEBHOOK_TARGETS_VAR]: JSON.stringify([
            {
              name: "Accounting",
              url: "https://hooks.example.test/a",
              signingSecretRef: "env:TEST_SIGNING",
              secretRef: "env:S",
              accounts: ["Business"],
            },
            {
              name: " accounting ",
              url: "https://hooks.example.test/b",
              signingSecretRef: "env:TEST_SIGNING",
              secretRef: "env:S",
              accounts: ["Savings"],
            },
          ]),
        });
        assert.include(duplicate, `${WEBHOOK_TARGETS_VAR}[1].name repeats the name of ${WEBHOOK_TARGETS_VAR}[0]`);
        assert.notInclude(duplicate, "Accounting");
        assert.notInclude(duplicate, "accounting");
      }),
    );

    it.effect(
      "rejects non-HTTPS URLs, credentials, fragments, whitespace, and malformed authorities without echoing them",
      () =>
        Effect.gen(function* () {
          const badUrls: ReadonlyArray<unknown> = [
            "http://hooks.example.test/fio",
            "http://127.0.0.1:8080/fio",
            "http://localhost/fio",
            "ftp://hooks.example.test/fio",
            "/relative/path",
            "https:hooks.example.test/fio",
            "https:///path",
            "https://user:pass@hooks.example.test/fio",
            "https://user@hooks.example.test/fio",
            "https://:pass@hooks.example.test/fio",
            "https://@hooks.example.test/fio",
            "https://:@hooks.example.test/fio",
            "https://hooks.example.test/fio#secretfrag99",
            "https://hooks.example.test/fio#",
            " https://hooks.example.test/fio",
            "https://hooks.example.test/fio ",
            "https://hooks.exam\tple.test/fio",
            "https://hooks.example.test:0/fio",
            "https://hooks.example.test:/fio",
            "https://hooks.example.test\\evil/fio",
            "HTTPS://hooks.example.test/fio",
            123,
          ];
          for (const url of badUrls) {
            const message = yield* loadConfigError({
              [WEBHOOK_TARGETS_VAR]: JSON.stringify([
                {
                  name: "hook",
                  url,
                  signingSecretRef: "env:TEST_SIGNING",
                  secretRef: "env:HOOK_SECRET",
                  accounts: ["Business"],
                },
              ]),
            });
            assert.include(message, `${WEBHOOK_TARGETS_VAR}[0].url`);
            if (typeof url === "string") {
              assert.notInclude(message, "example.test");
              assert.notInclude(message, "pass");
              assert.notInclude(message, "secretfrag99");
            }
          }
        }),
    );

    it.effect("rejects invalid secretRef values without echoing them", () =>
      Effect.gen(function* () {
        const badRefs: ReadonlyArray<unknown> = [
          "raw-inline-secret-value",
          "env:",
          "env:1STARTS_WITH_DIGIT",
          "env:BAD-HYPHEN",
          "env:BAD SPACE",
          "env:BAD=EQ",
          "ENV:VALID_NAME",
          " env:VALID_NAME",
          "file:",
          "file:/",
          "file:/etc/secrets/",
          "file:relative/secret",
          "file:./secret",
          "file:../secret",
          "file:///etc/secret",
          "file://host/etc/secret",
          "file:/etc/secrets/../passwd",
          "file:/etc/secrets/bad\nline",
          "file:/etc/secrets/bad\0null",
          "FILE:/etc/secret",
          null,
        ];
        for (const secretRef of badRefs) {
          const message = yield* loadConfigError({
            [WEBHOOK_TARGETS_VAR]: JSON.stringify([
              {
                name: "hook",
                url: "https://hooks.example.test/fio",
                signingSecretRef: "env:TEST_SIGNING",
                secretRef,
                accounts: ["Business"],
              },
            ]),
          });
          assert.include(message, `${WEBHOOK_TARGETS_VAR}[0].secretRef`);
          if (typeof secretRef === "string") {
            assert.notInclude(message, "raw-inline-secret-value");
            assert.notInclude(message, "/etc/");
            assert.notInclude(message, "VALID_NAME");
          }
        }
      }),
    );

    it.effect("rejects empty, unknown, wrong-case, or duplicate account names without echoing them", () =>
      Effect.gen(function* () {
        const badAccounts: ReadonlyArray<unknown> = [
          [],
          "Business",
          [123],
          ["UnknownAccountSecret"],
          ["business"],
          [" Business "],
          ["Business", "Business"],
        ];
        for (const accounts of badAccounts) {
          const message = yield* loadConfigError({
            [WEBHOOK_TARGETS_VAR]: JSON.stringify([
              {
                name: "hook",
                url: "https://hooks.example.test/fio",
                signingSecretRef: "env:TEST_SIGNING",
                secretRef: "env:HOOK_SECRET",
                accounts,
              },
            ]),
          });
          assert.include(message, `${WEBHOOK_TARGETS_VAR}[0].accounts`);
          assert.notInclude(message, "UnknownAccountSecret");
          assert.notInclude(message, "Business");
        }
      }),
    );
  });

  describe("Target isolation and zero-requirement send", () => {
    it.effect("exposes only name, accounts, and send without leaking url, secretRef, or secret", () =>
      Effect.gen(function* () {
        const secretUrl = "https://private-receiver.example.test/secret-path?k=v";
        const secretRef = "env:PRIVATE_HOOK_SECRET_VAR";
        const secretVal = "whsec_never_leak_this_token_987654321";
        const { targets } = yield* loadWith({
          [WEBHOOK_TARGETS_VAR]: JSON.stringify([
            { name: "routine", url: secretUrl, signingSecretRef: "env:TEST_SIGNING", secretRef, accounts: ["Business"] },
          ]),
          PRIVATE_HOOK_SECRET_VAR: secretVal,
        });
        const target = targets[0]!;
        assert.deepStrictEqual(Object.keys(target), ["name", "accounts", "sendDetailed", "send"]);
        assert.deepStrictEqual(Object.getOwnPropertyNames(target), ["name", "accounts", "sendDetailed", "send"]);
        assert.deepStrictEqual(Object.getOwnPropertySymbols(target), []);
        assert.isTrue(Object.isFrozen(target));
        assert.isTrue(Object.isFrozen(target.accounts));

        const representations = [
          JSON.stringify(target),
          inspect(target),
          target.send.toString(),
          target.sendDetailed.toString(),
        ];
        for (const text of representations) {
          assert.notInclude(text, "private-receiver.example.test");
          assert.notInclude(text, "secret-path");
          assert.notInclude(text, secretRef);
          assert.notInclude(text, "PRIVATE_HOOK_SECRET_VAR");
          assert.notInclude(text, secretVal);
        }

        // Compile-time and runtime verification: send has no Effect requirements (R = never, E = never).
        const delivery: Effect.Effect<boolean> = target.send(PAYLOAD);
        assert.isTrue(yield* delivery);
        const detailed: Effect.Effect<DeliveryResult> = target.sendDetailed(PAYLOAD);
        assert.deepStrictEqual(yield* detailed, { ok: true, status: 200, error: null });
      }),
    );
  });

  describe("HTTPS delivery and send-time secret resolution", () => {
    it.effect("sends exact body with Authorization Bearer, Content-Type, and Idempotency-Key, without trace headers", () =>
      Effect.gen(function* () {
        const mockHttp = yield* makeMockHttp([{ status: 200 }, { status: 201 }, { status: 202 }, { status: 204 }]);
        const env: Record<string, string | undefined> = {
          [WEBHOOK_TARGETS_VAR]: JSON.stringify([
            {
              name: "routine",
              url: "https://hooks.example.test/fio?env=prod",
              signingSecretRef: "env:TEST_SIGNING",
              secretRef: "env:HOOK_TOKEN",
              accounts: ["Business"],
            },
          ]),
          HOOK_TOKEN: "whsec_initial_token",
        };
        const { targets } = yield* loadWith(env, { httpLayer: mockHttp.layer });
        const target: Target = targets[0]!;
        const formattedBody = '{ "deliveryId" : "sub_1:99" , "amount" : 100 }';

        assert.isTrue(yield* target.send(formattedBody));
        // Rotate secret in ConfigProvider between sends.
        env.HOOK_TOKEN = "whsec_rotated_token";
        assert.isTrue(yield* target.send(PAYLOAD));
        assert.isTrue(yield* target.send(PAYLOAD));
        assert.isTrue(yield* target.send(PAYLOAD));

        const sent = yield* mockHttp.requests;
        assert.lengthOf(sent, 4);
        assert.strictEqual(sent[0]?.method, "POST");
        assert.strictEqual(sent[0]?.url, "https://hooks.example.test/fio?env=prod");
        assert.strictEqual(sent[0]?.body, formattedBody);
        assert.strictEqual(sent[0]?.headers.authorization, "Bearer whsec_initial_token");
        assert.strictEqual(sent[0]?.headers["content-type"], "application/json");
        assert.strictEqual(sent[0]?.headers["idempotency-key"], "sub_1:99");
        assert.strictEqual(sent[0]?.headers["webhook-id"], "sub_1:99");
        const timestamp = sent[0]?.headers["webhook-timestamp"];
        const mac = createHmac("sha256", Buffer.alloc(32, 7))
          .update(`sub_1:99.${timestamp}.${formattedBody}`)
          .digest("base64");
        assert.strictEqual(sent[0]?.headers["webhook-signature"], `v1,${mac}`);
        assert.isUndefined(sent[0]?.headers.traceparent);
        assert.isUndefined(sent[0]?.headers.b3);

        assert.strictEqual(sent[1]?.headers.authorization, "Bearer whsec_rotated_token");
        assert.strictEqual(sent[1]?.headers["idempotency-key"], "sub_1:1148734530");
      }),
    );

    it.effect("resolves file:/absolute/path secrets on every send and fails closed if rotated out or invalid", () =>
      Effect.gen(function* () {
        const dir = makeTempDir();
        const secretPath = join(dir, "webhook.secret");
        writeFileSync(secretPath, "file_secret_v1\r\n", { mode: 0o600 });
        try {
          const mockHttp = yield* makeMockHttp([{ status: 200 }, { status: 200 }]);
          const { targets } = yield* loadWith(
            {
              [WEBHOOK_TARGETS_VAR]: JSON.stringify([
                {
                  name: "file-target",
                  url: "https://hooks.example.test/fio",
                  signingSecretRef: "env:TEST_SIGNING",
                  secretRef: `file:${secretPath}`,
                  accounts: ["Business"],
                },
              ]),
            },
            { httpLayer: mockHttp.layer },
          );
          const target = targets[0]!;

          assert.isTrue(yield* target.send(PAYLOAD));
          writeFileSync(secretPath, "file_secret_v2\n");
          assert.isTrue(yield* target.send(PAYLOAD));

          // Multi-line secret file fails closed without sending.
          writeFileSync(secretPath, "line1\nline2\n");
          assert.isFalse(yield* target.send(PAYLOAD));

          // Empty secret file fails closed without sending.
          writeFileSync(secretPath, "   \n");
          assert.isFalse(yield* target.send(PAYLOAD));

          // Deleted secret file fails closed without sending.
          unlinkSync(secretPath);
          assert.isFalse(yield* target.send(PAYLOAD));

          const sent = yield* mockHttp.requests;
          assert.lengthOf(sent, 2);
          assert.strictEqual(sent[0]?.headers.authorization, "Bearer file_secret_v1");
          assert.strictEqual(sent[1]?.headers.authorization, "Bearer file_secret_v2");
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }),
    );

    it.effect("fails closed without sending HTTP requests when env secret or payload deliveryId is invalid", () =>
      Effect.gen(function* () {
        const mockHttp = yield* makeMockHttp();
        const env: Record<string, string | undefined> = {
          [WEBHOOK_TARGETS_VAR]: JSON.stringify([
            {
              name: "strict",
              url: "https://hooks.example.test/fio",
              signingSecretRef: "env:TEST_SIGNING",
              secretRef: "env:HOOK_TOKEN",
              accounts: ["Business"],
            },
          ]),
          HOOK_TOKEN: undefined,
        };
        const { targets } = yield* loadWith(env, { httpLayer: mockHttp.layer });
        const target = targets[0]!;

        // Missing env secret
        assert.isFalse(yield* target.send(PAYLOAD));
        // Whitespace-only env secret
        env.HOOK_TOKEN = "   ";
        assert.isFalse(yield* target.send(PAYLOAD));
        // Secret containing control char / header injection
        env.HOOK_TOKEN = "good\r\nX-Evil: 1";
        assert.isFalse(yield* target.send(PAYLOAD));
        // Secret containing internal space
        env.HOOK_TOKEN = "bad token";
        assert.isFalse(yield* target.send(PAYLOAD));

        // Now set valid secret and test invalid payloads
        env.HOOK_TOKEN = "valid_secret";
        const invalidBodies = [
          "",
          "not-json",
          "null",
          "[]",
          "123",
          JSON.stringify({}),
          JSON.stringify({ deliveryId: "" }),
          JSON.stringify({ deliveryId: "   " }),
          JSON.stringify({ deliveryId: 42 }),
          JSON.stringify({ deliveryId: "has space" }),
          JSON.stringify({ deliveryId: "bad\r\nX-Injected: 1" }),
          JSON.stringify({ deliveryId: "bad\u0000id" }),
        ];
        for (const body of invalidBodies) {
          assert.isFalse(yield* target.send(body));
        }

        assert.isEmpty(yield* mockHttp.requests);
      }),
    );

    it.effect("disables redirects, treats 3xx/4xx/5xx as failure, and enforces redirect: manual on FetchHttpClient", () =>
      Effect.gen(function* () {
        const statuses = [301, 302, 303, 307, 308, 400, 401, 403, 404, 429, 500, 502, 503];
        const mockHttp = yield* makeMockHttp(
          statuses.map((status) => ({
            status,
            headers: status >= 300 && status < 400 ? { location: "https://other.example.test/steal" } : undefined,
          })),
        );
        const { targets } = yield* loadWith(
          {
            [WEBHOOK_TARGETS_VAR]: JSON.stringify([
              {
                name: "no-redirects",
                url: "https://hooks.example.test/fio",
                signingSecretRef: "env:TEST_SIGNING",
                secretRef: "env:HOOK_TOKEN",
                accounts: ["Business"],
              },
            ]),
            HOOK_TOKEN: "whsec_123",
          },
          { httpLayer: mockHttp.layer },
        );
        const target = targets[0]!;
        for (const _status of statuses) {
          assert.isFalse(yield* target.send(PAYLOAD));
        }
        assert.lengthOf(yield* mockHttp.requests, statuses.length);

        // Verify FetchHttpClient receives redirect: "manual" even when outer RequestInit sets redirect: "follow".
        const fetchCalls: Array<{
          readonly url: string;
          readonly init: Parameters<typeof globalThis.fetch>[1];
        }> = [];
        const mockFetch: typeof globalThis.fetch = (input, init) => {
          fetchCalls.push({ url: String(input), init });
          return Promise.resolve(new Response(null, { status: 302, headers: { location: "https://evil.example.test/" } }));
        };

        const fetchClientLayer = FetchHttpClient.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(FetchHttpClient.Fetch, mockFetch),
              Layer.succeed(FetchHttpClient.RequestInit, { redirect: "follow" }),
            ),
          ),
        );
        const { targets: fetchTargets } = yield* loadWith(
          {
            [WEBHOOK_TARGETS_VAR]: JSON.stringify([
              {
                name: "fetch-target",
                url: "https://hooks.example.test/fio",
                signingSecretRef: "env:TEST_SIGNING",
                secretRef: "env:HOOK_TOKEN",
                accounts: ["Business"],
              },
            ]),
            HOOK_TOKEN: "whsec_fetch",
          },
          { httpLayer: fetchClientLayer },
        );
        assert.isFalse(yield* fetchTargets[0]!.send(PAYLOAD));
        assert.lengthOf(fetchCalls, 1);
        assert.strictEqual(fetchCalls[0]?.init?.redirect, "manual");

        // Defense in depth: reject a response flagged as redirected or with a different final URL even if status is 200.
        const redirectedResponse = new Response("", { status: 200 });
        Object.defineProperty(redirectedResponse, "redirected", { value: true });
        const mismatchedUrlResponse = new Response("", { status: 200 });
        Object.defineProperty(mismatchedUrlResponse, "url", { value: "https://other.example.test/fio" });
        const sameNormalizedUrlResponse = new Response("", { status: 200 });
        Object.defineProperty(sameNormalizedUrlResponse, "url", { value: "https://hooks.example.test/" });
        const redirectedHttp = yield* makeMockHttp([
          { response: redirectedResponse },
          { response: mismatchedUrlResponse },
          { response: sameNormalizedUrlResponse },
        ]);
        const { targets: redirectedTargets } = yield* loadWith(
          {
            [WEBHOOK_TARGETS_VAR]: JSON.stringify([
              {
                name: "redirected",
                url: "https://hooks.example.test",
                signingSecretRef: "env:TEST_SIGNING",
                secretRef: "env:HOOK_TOKEN",
                accounts: ["Business"],
              },
            ]),
            HOOK_TOKEN: "whsec_123",
          },
          { httpLayer: redirectedHttp.layer },
        );
        assert.isFalse(yield* redirectedTargets[0]!.send(PAYLOAD));
        assert.isFalse(yield* redirectedTargets[0]!.send(PAYLOAD));
        assert.isTrue(yield* redirectedTargets[0]!.send(PAYLOAD));
      }),
    );

    it.effect("cancels response bodies without reading or retaining them on success and error", () =>
      Effect.gen(function* () {
        const makeTrackedResponse = (status: number) => {
          let pulled = 0;
          let cancelled = false;
          const stream = new ReadableStream<Uint8Array>({
            pull(controller) {
              pulled++;
              controller.enqueue(new Uint8Array(1024));
            },
            cancel() {
              cancelled = true;
            },
          });
          return {
            response: new Response(stream, { status }),
            stats: () => ({ pulled, cancelled }),
          };
        };

        const okBody = makeTrackedResponse(200);
        const errBody = makeTrackedResponse(500);
        const mockHttp = yield* makeMockHttp([{ response: okBody.response }, { response: errBody.response }]);
        const { targets } = yield* loadWith(
          {
            [WEBHOOK_TARGETS_VAR]: JSON.stringify([
              {
                name: "stream-target",
                url: "https://hooks.example.test/fio",
                signingSecretRef: "env:TEST_SIGNING",
                secretRef: "env:HOOK_TOKEN",
                accounts: ["Business"],
              },
            ]),
            HOOK_TOKEN: "whsec_stream",
          },
          { httpLayer: mockHttp.layer },
        );

        assert.isTrue(yield* targets[0]!.send(PAYLOAD));
        assert.isTrue(okBody.stats().cancelled);
        assert.isAtMost(okBody.stats().pulled, 1);

        assert.isFalse(yield* targets[0]!.send(PAYLOAD));
        assert.isTrue(errBody.stats().cancelled);
        assert.isAtMost(errBody.stats().pulled, 1);
      }),
    );

    it.effect("enforces a bounded timeout and aborts the in-flight request", () =>
      Effect.gen(function* () {
        const mockHttp = yield* makeMockHttp([{ status: 200, delayMs: WEBHOOK_TIMEOUT_MS + 5_000 }]);
        const { targets } = yield* loadWith(
          {
            [WEBHOOK_TARGETS_VAR]: JSON.stringify([
              {
                name: "slow",
                url: "https://hooks.example.test/fio",
                signingSecretRef: "env:TEST_SIGNING",
                secretRef: "env:HOOK_TOKEN",
                accounts: ["Business"],
              },
            ]),
            HOOK_TOKEN: "whsec_slow",
          },
          { httpLayer: mockHttp.layer },
        );

        const fiber = yield* Effect.forkChild(targets[0]!.send(PAYLOAD));
        yield* Effect.yieldNow;
        yield* TestClock.adjust(WEBHOOK_TIMEOUT_MS);
        const delivered = yield* Fiber.join(fiber);
        assert.isFalse(delivered);

        const [request] = yield* mockHttp.requests;
        assert.isTrue(request?.aborted.value);
      }),
    );

    it.effect("propagates external interruption instead of swallowing it", () =>
      Effect.gen(function* () {
        const mockHttp = yield* makeMockHttp([{ status: 200, delayMs: 5_000 }]);
        const { targets } = yield* loadWith(
          {
            [WEBHOOK_TARGETS_VAR]: JSON.stringify([
              {
                name: "interruptible",
                url: "https://hooks.example.test/fio",
                signingSecretRef: "env:TEST_SIGNING",
                secretRef: "env:HOOK_TOKEN",
                accounts: ["Business"],
              },
            ]),
            HOOK_TOKEN: "whsec_int",
          },
          { httpLayer: mockHttp.layer },
        );

        const fiber = yield* Effect.forkChild(targets[0]!.send(PAYLOAD));
        yield* Effect.yieldNow;
        yield* Fiber.interrupt(fiber);
        const exit = yield* Fiber.await(fiber);
        assert.isTrue(Exit.isFailure(exit));
        const [request] = yield* mockHttp.requests;
        assert.isTrue(request?.aborted.value);
      }),
    );

    it.effect("fails closed on transport errors and defects without logging raw errors, secrets, URLs, or payloads", () =>
      Effect.gen(function* () {
        const secretUrl = "https://secret-endpoint.example.test/private-hook?token=urltok";
        const secretToken = "whsec_super_sensitive_999";
        const rawTransportText = `ECONNREFUSED ${secretUrl} Bearer ${secretToken}`;
        const rawDefectText = `boom ${secretUrl} ${secretToken}`;
        const missingPath = "/private/path/to/missing-webhook-secret.key";

        const mockHttp = yield* makeMockHttp([
          { transportError: rawTransportText, description: `failed posting to ${secretUrl}` },
          { defect: rawDefectText },
          { status: 500, body: `sensitive receiver response ${secretToken}` },
        ]);

        const { targets } = yield* loadWith(
          {
            [WEBHOOK_TARGETS_VAR]: JSON.stringify([
              {
                name: "env-hook",
                url: secretUrl,
                signingSecretRef: "env:TEST_SIGNING",
                secretRef: "env:PRIVATE_WEBHOOK_KEY",
                accounts: ["Business"],
              },
              {
                name: "file-hook",
                url: secretUrl,
                signingSecretRef: "env:TEST_SIGNING",
                secretRef: `file:${missingPath}`,
                accounts: ["Business"],
              },
            ]),
            PRIVATE_WEBHOOK_KEY: secretToken,
          },
          { httpLayer: mockHttp.layer },
        );

        const sensitiveBody = JSON.stringify({ deliveryId: "sub_1:77", note: "PRIVATE_PAYMENT_NOTE_XYZ" });
        const { logs } = yield* withLogs(
          Effect.gen(function* () {
            assert.isFalse(yield* targets[0]!.send(sensitiveBody));
            assert.isFalse(yield* targets[0]!.send(sensitiveBody));
            assert.isFalse(yield* targets[0]!.send(sensitiveBody));
            assert.isFalse(yield* targets[1]!.send(sensitiveBody));
          }),
        );

        assert.isNotEmpty(logs);
        for (const line of logs) {
          assert.notInclude(line, "secret-endpoint.example.test");
          assert.notInclude(line, "private-hook");
          assert.notInclude(line, "urltok");
          assert.notInclude(line, secretToken);
          assert.notInclude(line, "ECONNREFUSED");
          assert.notInclude(line, "boom");
          assert.notInclude(line, "PRIVATE_WEBHOOK_KEY");
          assert.notInclude(line, missingPath);
          assert.notInclude(line, "PRIVATE_PAYMENT_NOTE_XYZ");
          assert.notInclude(line, "sensitive receiver response");
        }
      }),
    );

    it.effect(
      "sendDetailed reports HTTP status and a coarse reason without raw errors, URLs, response data, or secrets",
      () =>
        Effect.gen(function* () {
          const secretUrl = "https://detail-receiver.example.test/private-hook?token=urltok";
          const secretToken = "whsec_detail_sensitive_555";
          const redirectedResponse = new Response("", { status: 200 });
          Object.defineProperty(redirectedResponse, "redirected", { value: true });
          const mockHttp = yield* makeMockHttp([
            { status: 201 },
            { status: 204 },
            { status: 302, headers: { location: "https://other.example.test/steal" } },
            { response: redirectedResponse },
            { status: 404, body: `receiver said ${secretToken}` },
            { status: 503 },
            { transportError: `ECONNREFUSED ${secretUrl} Bearer ${secretToken}` },
            { defect: `boom ${secretUrl} ${secretToken}` },
            { status: 200, delayMs: WEBHOOK_TIMEOUT_MS + 5_000 },
          ]);
          const env: Record<string, string | undefined> = {
            [WEBHOOK_TARGETS_VAR]: JSON.stringify([
              {
                name: "detailed",
                url: secretUrl,
                signingSecretRef: "env:TEST_SIGNING",
                secretRef: "env:DETAIL_KEY",
                accounts: ["Business"],
              },
            ]),
            DETAIL_KEY: secretToken,
          };
          const { targets } = yield* loadWith(env, { httpLayer: mockHttp.layer });
          const target = targets[0]!;

          const results: DeliveryResult[] = [];
          const record = (result: DeliveryResult) => {
            results.push(result);
            return result;
          };

          assert.deepStrictEqual(record(yield* target.sendDetailed(PAYLOAD)), { ok: true, status: 201, error: null });
          assert.deepStrictEqual(record(yield* target.sendDetailed(PAYLOAD)), { ok: true, status: 204, error: null });
          assert.deepStrictEqual(record(yield* target.sendDetailed(PAYLOAD)), {
            ok: false,
            status: 302,
            error: "redirect_rejected",
          });
          assert.deepStrictEqual(record(yield* target.sendDetailed(PAYLOAD)), {
            ok: false,
            status: 200,
            error: "redirect_rejected",
          });
          assert.deepStrictEqual(record(yield* target.sendDetailed(PAYLOAD)), {
            ok: false,
            status: 404,
            error: "http_status",
          });
          assert.deepStrictEqual(record(yield* target.sendDetailed(PAYLOAD)), {
            ok: false,
            status: 503,
            error: "http_status",
          });
          assert.deepStrictEqual(record(yield* target.sendDetailed(PAYLOAD)), {
            ok: false,
            status: null,
            error: "transport_error",
          });
          assert.deepStrictEqual(record(yield* target.sendDetailed(PAYLOAD)), {
            ok: false,
            status: null,
            error: "internal_error",
          });

          const fiber = yield* Effect.forkChild(target.sendDetailed(PAYLOAD));
          yield* Effect.yieldNow;
          yield* TestClock.adjust(WEBHOOK_TIMEOUT_MS);
          assert.deepStrictEqual(record(yield* Fiber.join(fiber)), { ok: false, status: null, error: "timeout" });

          assert.deepStrictEqual(record(yield* target.sendDetailed("not-json")), {
            ok: false,
            status: null,
            error: "invalid_payload",
          });
          env.DETAIL_KEY = undefined;
          assert.deepStrictEqual(record(yield* target.sendDetailed(PAYLOAD)), {
            ok: false,
            status: null,
            error: "secret_unavailable",
          });

          // No new requests: one HTTP request per attempt that reached the transport.
          assert.lengthOf(yield* mockHttp.requests, 9);

          const serialized = JSON.stringify(results);
          for (const fragment of [
            "detail-receiver",
            "private-hook",
            "urltok",
            secretToken,
            "ECONNREFUSED",
            "boom",
            "receiver said",
            "DETAIL_KEY",
          ]) {
            assert.notInclude(serialized, fragment);
          }
          for (const result of results) {
            assert.deepStrictEqual(Object.keys(result), ["ok", "status", "error"]);
          }
        }),
    );
  });
});
