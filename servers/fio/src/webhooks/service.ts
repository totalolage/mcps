import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { Context, Effect, Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import { Accounts } from "../accounts.js";
import { Database } from "../cache/db.js";
import { AppConfig } from "../config.js";
import { ConfigError } from "../errors.js";
import { makeWebhookStore, type WebhookStore } from "./store.js";
import { loadTargets, type Target } from "./targets.js";
import { makeWorker, runWorker } from "./worker.js";

export interface Settings {
  readonly store: WebhookStore;
  readonly targets: readonly Target[];
}
export class Webhooks extends Context.Service<
  Webhooks,
  (Settings & Pick<ReturnType<typeof makeWorker>, "onCommit">) | null
>()("fio/Webhooks") {
  // Construct once outside the transport, even when no MCP client is connected.
  static readonly Live = Layer.unwrap(
    Effect.gen(function* () {
      const targets = yield* loadTargets.pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, FetchHttpClient.layer)));
      if (!targets.length) return Layer.succeed(Webhooks, null);
      const config = yield* AppConfig;
      if (!config.cache.enabled)
        return yield* new ConfigError({
          detail: "Webhook subscriptions require FIO_CACHE_ENABLED=true.",
        });
      return Layer.effect(
        Webhooks,
        Effect.gen(function* () {
          const store = yield* makeWebhookStore();
          const worker = makeWorker(store, targets, yield* Accounts, config.cache);
          yield* runWorker(worker);
          return { store, targets, onCommit: worker.onCommit };
        }),
      ).pipe(Layer.provide(Database.Live));
    }),
  ).pipe(Layer.provide(Layer.merge(Accounts.Live, AppConfig.Live)));
}
