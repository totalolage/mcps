import { Clock, Context, Deferred, Effect, Layer, Result, type Scope } from "effect";
import { McpProtocol, McpSchema, McpServer } from "effect/ai";
import { CurrentPrincipal, type Principal } from "../transport/principal.js";
import type { ServerInfo } from "../transport/server-info.js";

const version = McpProtocol.v2026_07_28.protocolVersion;
const subscriptionId = "io.modelcontextprotocol/subscriptionId";
const pollInterval = "1 minute";
const forgetAfterMs = 7 * 24 * 60 * 60 * 1_000;
const maxUris = 8;
const maxUriLength = 2_048;

interface EventRow {
  readonly id: string;
}

export interface EventSnapshot {
  /** The immutable grant-bound source identity. Never sent to the client. */
  readonly source: string;
  readonly read: Effect.Effect<ReadonlyArray<EventRow>, string>;
  /**
   * Optional change signal for subscriptions. A stream acquires it once per
   * URI before its first read and closes the scope when the stream ends.
   * The returned wait completes after the next source change since
   * acquisition or since the previous wait completed. The provider buffers
   * and coalesces changes, and an interrupted wait must not drop one. When
   * every subscribed snapshot has a watch, streams read only after a change
   * instead of on a fixed interval. resources/read never acquires it.
   */
  readonly watch?: Effect.Effect<Effect.Effect<void>, never, Scope.Scope> | undefined;
}

export interface EventResource {
  readonly name: string;
  readonly description: string;
  /** A single label segment, followed by optional RFC 6570 query variables. */
  readonly uriTemplate: string;
  /** Validate the URI and current grant before opening the source. Errors are safe for clients. */
  readonly open: (uri: string, principal: Principal) => Effect.Effect<EventSnapshot, string>;
}

/** A stream can outlive the token used to open it. HTTP supplies a fresh auth check. */
export const RecheckEventPrincipal = Context.Reference<Effect.Effect<Principal, string> | undefined>(
  "mcps/mcp/RecheckEventPrincipal",
  { defaultValue: () => undefined },
);

const activeSubscription = Context.Reference<{
  readonly acknowledged: Deferred.Deferred<void>;
  readonly authorized: Effect.Effect<Principal, string>;
  readonly authorizationFailed: Deferred.Deferred<never, string>;
} | undefined>("mcps/mcp/ActiveEventSubscription", { defaultValue: () => undefined });

const mimeType = "application/json";

/** The same grant and filters apply when reading the resource after an update. */
export const eventResourceLayer = (events: EventResource, local?: Principal) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const path = events.uriTemplate.replace(/\{\?[^}]+\}$/, "");
      yield* server.addResourceTemplate({
        template: McpSchema.ResourceTemplate.make({
          uriTemplate: events.uriTemplate,
          name: events.name,
          description: events.description,
          mimeType,
        }),
        annotations: Context.make(McpSchema.EnabledWhen, (client) => client.protocolVersion === version),
        // Match the prefix so the router's named-parameter length limit
        // doesn't reject valid labels. The provider validates the full URI.
        routerPath: path.replace(":", "::").replace(/\{[^{}]+\}/, "*"),
        completions: {},
        handle: Effect.fnUntraced(function* (uri: string) {
          const principal = local ?? (yield* CurrentPrincipal);
          const snapshot = yield* events.open(uri, principal).pipe(Effect.mapError((message) => new McpSchema.InvalidParams({ message })));
          const rows = yield* snapshot.read.pipe(Effect.mapError((message) => new McpSchema.InternalError({ message })));
          return McpSchema.ReadResourceResult.make({
            contents: [McpSchema.TextResourceContents.make({ uri, mimeType, text: JSON.stringify(rows) })],
          });
        }),
      });
    }),
  );

interface ListenRequest {
  readonly notifications: {
    readonly resourceSubscriptions?: ReadonlyArray<string> | undefined;
  };
}

interface ListenContext {
  readonly client: { readonly id: number };
  readonly requestId: string | number;
}

interface ListenError {
  readonly code: number;
  readonly message: string;
}

type Listen = (request: ListenRequest, context: ListenContext) => Effect.Effect<unknown, ListenError, Scope.Scope>;
type Send = (version: string, clientId: number, notification: McpProtocol.ProjectedNotification) => Effect.Effect<void>;

interface ListenTarget {
  readonly context: { readonly sendNotification?: Send | undefined };
  readonly install: (protocol: unknown, rpcs: unknown, handlers: Record<string, unknown>) => Effect.Effect<void>;
}

interface WatchedResource {
  readonly uri: string;
  readonly source: string;
  readonly seen: Map<string, number>;
  readonly changed: Effect.Effect<void> | undefined;
}

function hasNewRows(seen: Map<string, number>, rows: ReadonlyArray<EventRow>, now: number) {
  let changed = false;
  for (const { id } of rows) {
    if (!seen.has(id)) changed = true;
    seen.set(id, now);
  }
  for (const [id, lastSeen] of seen) {
    if (now - lastSeen > forgetAfterMs) seen.delete(id);
  }
  return changed;
}

const listenForEvents = (nativeListen: Listen, send: Send, events: EventResource, info: ServerInfo, local?: Principal): Listen =>
  Effect.fnUntraced(function* (request: ListenRequest, context: ListenContext) {
    const requested = request.notifications.resourceSubscriptions ?? [];
    if (requested.length > maxUris || requested.some((uri) => uri.length > maxUriLength)) {
      return yield* Effect.fail({ code: -32602, message: "A subscription accepts up to 8 resource URIs of up to 2048 characters each." });
    }
    const uris = Array.from(new Set(requested));
    const principal = local ?? (yield* CurrentPrincipal);
    const recheck =
      local === undefined
        ? (yield* RecheckEventPrincipal) ?? Effect.fail("The subscription authorization is unavailable.")
        : Effect.succeed(local);
    const authorized = recheck.pipe(
      Effect.timeoutOrElse({
        duration: "10 seconds",
        orElse: () => Effect.fail("The subscription authorization is unavailable."),
      }),
      Effect.filterOrFail((current) => current.subject === principal.subject, () => "The subscription authorization changed."),
    );
    // Change watches belong to this stream's scope, so they are released on
    // completion, errors, disconnects and authorization loss. Acquiring them
    // before the initial read keeps changes after the baseline from being lost.
    const watched = yield* Effect.forEach(uris, (uri) =>
      Effect.flatMap(events.open(uri, principal), ({ source, watch }) =>
        watch === undefined
          ? Effect.sync((): WatchedResource => ({ uri, source, seen: new Map(), changed: undefined }))
          : Effect.map(watch, (changed): WatchedResource => ({ uri, source, seen: new Map(), changed })),
      ),
    ).pipe(
      Effect.mapError((message) => ({ code: -32602, message })),
    );
    const resolve = Effect.fnUntraced(function* (current: Principal, resource: WatchedResource) {
      const snapshot = yield* events.open(resource.uri, current);
      if (snapshot.source !== resource.source) return yield* Effect.fail("The subscription source changed.");
      return snapshot;
    });
    const resolveAll = Effect.flatMap(authorized, (current) =>
      Effect.forEach(watched, (resource) => Effect.map(resolve(current, resource), (snapshot) => ({ resource, snapshot }))),
    );
    const acknowledged = yield* Deferred.make<void>();
    const authorizationFailed = yield* Deferred.make<never, string>();
    const end = Effect.fnUntraced(function* (message: string) {
      if (!(yield* Deferred.isDone(acknowledged))) return yield* Effect.fail({ code: -32602, message });
      return {
        resultType: "complete",
        _meta: { [subscriptionId]: context.requestId, "io.modelcontextprotocol/serverInfo": { name: info.name, version: info.version } },
      };
    });
    // This runs separately from upstream reads and transport writes so an
    // authorization failure can interrupt either while it is pending.
    const watchAuthorization = Effect.raceFirst(
      Effect.forever(Effect.sleep(pollInterval).pipe(Effect.andThen(resolveAll))),
      Deferred.await(authorizationFailed),
    ).pipe(Effect.catch(end));

    const changes = watched.flatMap(({ changed }) => (changed === undefined ? [] : [changed]));
    const nextCheck =
      changes.length > 0 && changes.length === watched.length ? Effect.raceAll(changes) : Effect.sleep(pollInterval);

    const poll = Effect.gen(function* () {
      while (true) {
        yield* nextCheck;
        const sources = yield* resolveAll;
        const results = yield* Effect.forEach(
          sources,
          ({ resource, snapshot }) => Effect.map(Effect.result(snapshot.read), (rows) => ({ resource, rows })),
          { concurrency: maxUris },
        );
        const checkedAt = yield* Clock.currentTimeMillis;
        for (const { resource, rows } of results) {
          yield* resolve(yield* authorized, resource);
          if (Result.isFailure(rows) || !hasNewRows(resource.seen, rows.success, checkedAt)) continue;
          yield* send(version, context.client.id, {
            tag: "notifications/resources/updated",
            payload: { _meta: { [subscriptionId]: context.requestId }, uri: resource.uri },
          });
        }
      }
    }).pipe(Effect.catch(end));
    const notifications =
      request.notifications.resourceSubscriptions === undefined
        ? request.notifications
        : { ...request.notifications, resourceSubscriptions: uris };
    const listen = Effect.gen(function* () {
      const initial = yield* resolveAll.pipe(Effect.mapError((message) => ({ code: -32602, message })));
      const now = yield* Clock.currentTimeMillis;
      yield* Effect.forEach(
        initial,
        ({ resource, snapshot }) => Effect.map(snapshot.read, (rows) => hasNewRows(resource.seen, rows, now)),
        { concurrency: maxUris, discard: true },
      ).pipe(Effect.mapError((message) => ({ code: -32603, message })));
      yield* resolveAll.pipe(Effect.mapError((message) => ({ code: -32602, message })));
      return yield* Effect.raceFirst(
        nativeListen({ ...request, notifications }, context).pipe(
          Effect.provideService(activeSubscription, { acknowledged, authorized, authorizationFailed }),
        ),
        Deferred.await(acknowledged).pipe(Effect.andThen(poll)),
      );
    });
    return yield* Effect.raceFirst(listen, watchAuthorization);
  }, Effect.scoped);

/**
 * Effect owns the POST stream, acknowledgment, cancellation and ordinary list
 * notifications. Its default handler accepts arbitrary URIs and takes no
 * resource lifecycle hook. Interpose at adapter installation so each stream
 * checks its own URIs and sends updates only on that stream.
 */
export function eventProtocols(info: ServerInfo, events: EventResource, local?: Principal): ServerInfo["protocols"] {
  const adapter = McpProtocol.v2026_07_28;
  const install = (adapter as McpProtocol.AnyProtocolAdapter<string, never>).installHandlers;
  return [
    ...info.protocols,
    {
      ...adapter,
      installHandlers: (core, lifecycle, target: ListenTarget) => {
        const send = target.context.sendNotification;
        if (send === undefined) return install(core, lifecycle, target);
        return install(core, lifecycle, {
          ...target,
          context: {
            ...target.context,
            sendNotification: Effect.fnUntraced(function* (
              revision: string,
              clientId: number,
              notification: McpProtocol.ProjectedNotification,
            ) {
              const active = yield* activeSubscription;
              const sendMessage = send(revision, clientId, notification);
              if (active === undefined) return yield* sendMessage;
              const current = yield* Effect.result(active.authorized);
              if (Result.isFailure(current)) {
                yield* Deferred.fail(active.authorizationFailed, current.failure);
                return;
              }
              yield* sendMessage;
              if (notification.tag === "notifications/subscriptions/acknowledged") {
                yield* Deferred.succeed(active.acknowledged, undefined);
              }
            }),
          },
          install: (protocol: unknown, rpcs: unknown, handlers: Record<string, unknown>) => {
            const listen = handlers["subscriptions/listen"];
            if (typeof listen !== "function") return Effect.die("Effect did not install MCP subscriptions/listen");
            return target.install(protocol, rpcs, {
              ...handlers,
              "subscriptions/listen": listenForEvents(listen as Listen, send, events, info, local),
            });
          },
        });
      },
    },
  ];
}
