import {
  DEFAULT_SERVER_QUICK_TUNNEL_STATE,
  type ServerQuickTunnelState,
} from "@zerocode/contracts";
import * as HostProcess from "@zerocode/shared/HostProcess";
import { formatHostForUrl, isWildcardHost } from "@zerocode/shared/hostClassification";
import {
  resolveCloudflaredForQuickTunnel,
  startCloudflareQuickTunnel,
} from "@zerocode/shared/quickTunnel";
import * as RelayClient from "@zerocode/shared/relayClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as ManagedLimits from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as RelayClientLedger from "./RelayClientLedger.ts";

interface QuickTunnelTarget {
  readonly host: string;
  readonly port: number;
}

export class QuickTunnelService extends Context.Service<
  QuickTunnelService,
  {
    readonly getState: () => Effect.Effect<ServerQuickTunnelState>;
    readonly setEnabled: (enabled: boolean) => Effect.Effect<ServerQuickTunnelState>;
    readonly changes: Stream.Stream<ServerQuickTunnelState>;
    readonly configureTarget: (target: QuickTunnelTarget) => Effect.Effect<void>;
    readonly startIfConfigured: () => Effect.Effect<void>;
  }
>()("zerocode/cloud/QuickTunnelService") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const managedPolicy = yield* ManagedPolicy.ManagedPolicy;
  const relayClient = yield* RelayClient.RelayClient;
  const relayClientLedger = yield* RelayClientLedger.RelayClientLedger;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const env = yield* HostProcess.Environment;

  const stateRef = yield* SubscriptionRef.make<ServerQuickTunnelState>(
    DEFAULT_SERVER_QUICK_TUNNEL_STATE,
  );
  const targetRef = yield* Ref.make<QuickTunnelTarget | null>(null);
  const activeScopeRef = yield* Ref.make<Scope.Closeable | null>(null);
  const generationRef = yield* Ref.make(0);
  const semaphore = yield* Semaphore.make(1);

  // Shares the enclosing operation's span during start/stop and shutdown.
  const closeActiveScope = Effect.fnUntraced(function* () {
    const scope = yield* Ref.getAndSet(activeScopeRef, null);
    if (scope !== null) {
      yield* Scope.close(scope, Exit.void).pipe(Effect.ignore);
    }
  });

  // Shares the enclosing operation's span.
  const resolveTargetUrl = Effect.fnUntraced(function* () {
    const configured = yield* Ref.get(targetRef);
    if (configured !== null) {
      return `http://${formatHostForUrl(configured.host)}:${String(configured.port)}`;
    }
    if (config.port > 0) {
      const host =
        config.host && !isWildcardHost(config.host) ? formatHostForUrl(config.host) : "127.0.0.1";
      return `http://${host}:${String(config.port)}`;
    }
    return null;
  });

  yield* Effect.addFinalizer(() =>
    Ref.update(generationRef, (generation) => generation + 1).pipe(
      Effect.andThen(closeActiveScope()),
      Effect.ignore,
    ),
  );

  const getState = Effect.fn("QuickTunnelService.getState")(function* () {
    return yield* SubscriptionRef.get(stateRef);
  });

  const configureTarget = Effect.fn("QuickTunnelService.configureTarget")(function* (
    target: QuickTunnelTarget,
  ) {
    yield* Ref.set(targetRef, target);
  });

  const setEnabled = Effect.fn("QuickTunnelService.setEnabled")(function* (enabled: boolean) {
    // Cancel any in-flight startup immediately before queuing behind the state semaphore.
    if (!enabled) {
      yield* Ref.update(generationRef, (generation) => generation + 1);
      yield* closeActiveScope();
    }
    return yield* semaphore.withPermit(
      Effect.gen(function* () {
        if (!enabled) {
          yield* Ref.update(generationRef, (generation) => generation + 1);
          yield* closeActiveScope();
          yield* SubscriptionRef.set(stateRef, DEFAULT_SERVER_QUICK_TUNNEL_STATE);
          return DEFAULT_SERVER_QUICK_TUNNEL_STATE;
        }

        if (!ManagedLimits.allowsRemoteClients(managedPolicy)) {
          yield* Ref.update(generationRef, (generation) => generation + 1);
          yield* closeActiveScope();
          const refused = ManagedLimits.refuseRemoteClients(
            managedPolicy,
            "so Cloudflare Quick Tunnel cannot be turned on",
          );
          const errorState: ServerQuickTunnelState = {
            enabled: false,
            status: "error",
            url: null,
            error: refused.message,
          };
          yield* SubscriptionRef.set(stateRef, errorState);
          return errorState;
        }

        const current = yield* SubscriptionRef.get(stateRef);
        const existingScope = yield* Ref.get(activeScopeRef);
        if (
          current.enabled &&
          current.status === "running" &&
          current.url !== null &&
          existingScope !== null
        ) {
          return current;
        }

        const generation = yield* Ref.updateAndGet(generationRef, (value) => value + 1);
        yield* closeActiveScope();

        const targetUrl = yield* resolveTargetUrl();
        if (targetUrl === null) {
          const errorState: ServerQuickTunnelState = {
            enabled: true,
            status: "error",
            url: null,
            error: "Server HTTP endpoint is not bound yet.",
          };
          yield* SubscriptionRef.set(stateRef, errorState);
          return errorState;
        }

        yield* SubscriptionRef.set(stateRef, {
          enabled: true,
          status: "starting",
          url: null,
          error: null,
        });

        const tunnelScope = yield* Scope.make("sequential");
        yield* Ref.set(activeScopeRef, tunnelScope);

        const started = yield* Effect.gen(function* () {
          const resolved = yield* resolveCloudflaredForQuickTunnel({ autoInstall: true }).pipe(
            Effect.provideService(RelayClient.RelayClient, relayClient),
          );
          return yield* startCloudflareQuickTunnel({
            executablePath: resolved.executablePath,
            targetUrl,
            env,
            onPid: (pid) => relayClientLedger.track(pid),
            onUnexpectedExit: Effect.fn("QuickTunnelService.onUnexpectedExit")(
              function* (exitCode, diagnostic) {
                if ((yield* Ref.get(generationRef)) !== generation) return;
                const errorMessage = diagnostic
                  ? `Cloudflare Quick Tunnel exited unexpectedly (code ${String(exitCode)}): ${diagnostic}`
                  : `Cloudflare Quick Tunnel exited unexpectedly (code ${String(exitCode)}).`;
                yield* Effect.logWarning("Cloudflare Quick Tunnel exited unexpectedly", {
                  exitCode,
                  ...(diagnostic === undefined ? {} : { diagnostic }),
                });
                yield* SubscriptionRef.set(stateRef, {
                  enabled: true,
                  status: "error",
                  url: null,
                  error: errorMessage,
                });
                // Detach scope close so this exit-watcher fiber inside tunnelScope does not interrupt itself.
                if ((yield* Ref.get(activeScopeRef)) === tunnelScope) {
                  yield* Ref.set(activeScopeRef, null);
                  yield* Scope.close(tunnelScope, Exit.void).pipe(Effect.ignore, Effect.forkDetach);
                }
              },
            ),
          }).pipe(
            Scope.provide(tunnelScope),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          );
        }).pipe(
          Effect.map((tunnel) => ({ ok: true as const, tunnel })),
          Effect.catchTags({
            QuickTunnelUnavailableError: (error) =>
              Effect.succeed({ ok: false as const, message: error.message }),
            QuickTunnelStartError: (error) =>
              Effect.succeed({ ok: false as const, message: error.message }),
            QuickTunnelTimeoutError: (error) =>
              Effect.succeed({ ok: false as const, message: error.message }),
          }),
          Effect.onInterrupt(() =>
            Effect.gen(function* () {
              if ((yield* Ref.get(activeScopeRef)) === tunnelScope) {
                yield* Ref.set(activeScopeRef, null);
              }
              yield* Scope.close(tunnelScope, Exit.void).pipe(Effect.ignore);
              if ((yield* Ref.get(generationRef)) === generation) {
                yield* SubscriptionRef.set(stateRef, DEFAULT_SERVER_QUICK_TUNNEL_STATE);
              }
            }),
          ),
        );

        if ((yield* Ref.get(generationRef)) !== generation) {
          yield* Scope.close(tunnelScope, Exit.void).pipe(Effect.ignore);
          return yield* SubscriptionRef.get(stateRef);
        }

        if (!started.ok) {
          if ((yield* Ref.get(activeScopeRef)) === tunnelScope) {
            yield* Ref.set(activeScopeRef, null);
          }
          yield* Scope.close(tunnelScope, Exit.void).pipe(Effect.ignore);
          const errorState: ServerQuickTunnelState = {
            enabled: true,
            status: "error",
            url: null,
            error: started.message,
          };
          yield* SubscriptionRef.set(stateRef, errorState);
          yield* Effect.logWarning("Failed to start Cloudflare Quick Tunnel", {
            error: started.message,
          });
          return errorState;
        }

        const runningState: ServerQuickTunnelState = {
          enabled: true,
          status: "running",
          url: started.tunnel.url,
          error: null,
        };
        yield* SubscriptionRef.set(stateRef, runningState);
        yield* Effect.logInfo("Cloudflare Quick Tunnel running", {
          url: started.tunnel.url,
          pid: started.tunnel.pid,
        });
        return runningState;
      }),
    );
  });

  const startIfConfigured = Effect.fn("QuickTunnelService.startIfConfigured")(function* () {
    if (!config.cloudflareQuickTunnelEnabled) return;
    const state = yield* setEnabled(true);
    if (state.status === "error") {
      yield* Effect.logWarning("Cloudflare Quick Tunnel did not start on server boot", {
        error: state.error,
      });
    }
  });

  return QuickTunnelService.of({
    getState,
    setEnabled,
    changes: SubscriptionRef.changes(stateRef),
    configureTarget,
    startIfConfigured,
  });
});

export const layer = Layer.effect(QuickTunnelService, make);

export const layerTest = Layer.succeed(
  QuickTunnelService,
  QuickTunnelService.of({
    getState: Effect.fn("QuickTunnelService.getState")(() =>
      Effect.succeed(DEFAULT_SERVER_QUICK_TUNNEL_STATE),
    ),
    setEnabled: Effect.fn("QuickTunnelService.setEnabled")(() =>
      Effect.succeed(DEFAULT_SERVER_QUICK_TUNNEL_STATE),
    ),
    changes: Stream.empty,
    configureTarget: Effect.fn("QuickTunnelService.configureTarget")(() => Effect.void),
    startIfConfigured: Effect.fn("QuickTunnelService.startIfConfigured")(() => Effect.void),
  }),
);
