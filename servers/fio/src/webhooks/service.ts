import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { intVar } from "@mcps/core/config/env.js";
import { Context, Effect, Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import { Accounts } from "../accounts.js";
import { Database } from "../cache/db.js";
import { AppConfig } from "../config.js";
import { ConfigError } from "../errors.js";
import { FioApi } from "../fio-api.js";
import { opensDatabase } from "../instance-lease.js";
import { makeWebhookStore, type WebhookStore } from "./store.js";
import { loadTargets, type Target } from "./targets.js";
import { makeWorker, runWorker } from "./worker.js";

export interface Settings {
  readonly store: WebhookStore;
  readonly targets: readonly Target[];
}
export class Webhooks extends Context.Service<Webhooks, Settings | null>()("fio/Webhooks") {
  // Construct once outside the transport, even when no MCP client is connected.
  static readonly Live = Layer.unwrap(
    Effect.gen(function* () {
      const targets = yield* loadTargets.pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, FetchHttpClient.layer)));
      if (!targets.length) return Layer.succeed(Webhooks, null);
      const config = yield* AppConfig;
      const seconds = yield* intVar("FIO_MCP_WEBHOOK_POLL_SECONDS", 120, 60);
      const pollSeconds = Math.max(seconds, Math.ceil((2 * config.rateLimitIntervalMs) / 1000));
      if (!opensDatabase(config))
        return yield* new ConfigError({
          detail: "Webhook subscriptions require the database lease. Enable FIO_CACHE_ENABLED or HTTP with OAuth.",
        });
      return Layer.effect(
        Webhooks,
        Effect.gen(function* () {
          const store = yield* makeWebhookStore();
          yield* runWorker(makeWorker(store, targets, yield* Accounts, yield* FioApi, config.cache, pollSeconds));
          return { store, targets };
        }),
      ).pipe(Layer.provide(Database.Live));
    }),
  );
}
