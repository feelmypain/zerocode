import {
  DEFAULT_SERVER_QUICK_TUNNEL_STATE,
  type ServerQuickTunnelState,
} from "@zerocode/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as RelayClient from "@zerocode/shared/relayClient";
import { assert, describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as QuickTunnelService from "./QuickTunnelService.ts";
import * as RelayClientLedger from "./RelayClientLedger.ts";

const encode = (line: string) => new TextEncoder().encode(`${line}\n`);

const availableRelayClientLayer = Layer.succeed(
  RelayClient.RelayClient,
  RelayClient.RelayClient.of({
    resolve: Effect.succeed({
      status: "available",
      executablePath: "/usr/local/bin/cloudflared",
      source: "managed",
      version: RelayClient.CLOUDFLARED_VERSION,
    }),
    install: Effect.die("install should not run when cloudflared is already available"),
    installWithProgress: () => Effect.die("unused"),
    pruneManagedVersions: Effect.void,
  }),
);

const serverConfigLayer = (overrides?: Partial<ServerConfig.ServerConfig["Service"]>) =>
  Layer.effect(
    ServerConfig.ServerConfig,
    Effect.map(ServerConfig.ServerConfig, (config) => ({
      ...config,
      host: "127.0.0.1",
      port: 3773,
      ...overrides,
    })),
  ).pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "zerocode-quick-tunnel-" })),
    Layer.provide(NodeServices.layer),
  );

describe("QuickTunnelService", () => {
  it.effect("starts, publishes URL changes, stops cleanly, and tracks/forgets PID", () =>
    Effect.gen(function* () {
      const trackedPids: Array<number> = [];
      const forgottenPids: Array<number> = [];
      let spawnedCommand: { command: string; args: ReadonlyArray<string> } | null = null;
      const killed = yield* Deferred.make<void>();
      const exitDeferred = yield* Deferred.make<ChildProcessSpawner.ExitCode>();

      const spawnerLayer = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => {
          if (ChildProcess.isStandardCommand(command)) {
            spawnedCommand = { command: command.command, args: command.args.map(String) };
          }
          return Effect.acquireRelease(
            Effect.succeed(
              ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(4242),
                exitCode: Deferred.await(exitDeferred),
                isRunning: Effect.succeed(true),
                kill: () => Deferred.succeed(killed, undefined).pipe(Effect.asVoid),
                unref: Effect.succeed(Effect.void),
                stdin: Sink.drain,
                stdout: Stream.empty,
                stderr: Stream.empty,
                all: Stream.make(
                  encode("INF Requesting new quick Tunnel on trycloudflare.com..."),
                  encode("INF |  https://bright-otter-17.trycloudflare.com  |"),
                ),
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              }),
            ),
            () => Deferred.succeed(killed, undefined).pipe(Effect.asVoid),
          );
        }),
      );

      const ledgerLayer = Layer.succeed(
        RelayClientLedger.RelayClientLedger,
        RelayClientLedger.RelayClientLedger.of({
          track: (pid) =>
            Effect.sync(() => {
              trackedPids.push(pid);
              return Effect.sync(() => {
                forgottenPids.push(pid);
              });
            }),
        }),
      );

      const service = yield* QuickTunnelService.QuickTunnelService.pipe(
        Effect.provide(
          QuickTunnelService.layer.pipe(
            Layer.provide(serverConfigLayer()),
            Layer.provide(ManagedPolicy.layerTest()),
            Layer.provide(availableRelayClientLayer),
            Layer.provide(ledgerLayer),
            Layer.provide(spawnerLayer),
          ),
        ),
      );

      yield* service.configureTarget({ host: "127.0.0.1", port: 4999 });
      expect(yield* service.getState()).toEqual(DEFAULT_SERVER_QUICK_TUNNEL_STATE);

      const observed = yield* Queue.unbounded<ServerQuickTunnelState>();
      const watcher = yield* service.changes.pipe(
        Stream.runForEach((state) => Queue.offer(observed, state)),
        Effect.forkScoped({ startImmediately: true }),
      );
      expect(yield* Queue.take(observed)).toEqual(DEFAULT_SERVER_QUICK_TUNNEL_STATE);

      const running = yield* service.setEnabled(true);
      expect(running).toEqual({
        enabled: true,
        status: "running",
        url: "https://bright-otter-17.trycloudflare.com/",
        error: null,
      });
      expect(spawnedCommand).toEqual({
        command: "/usr/local/bin/cloudflared",
        args: ["tunnel", "--no-autoupdate", "--loglevel", "info", "--url", "http://127.0.0.1:4999"],
      });
      expect(trackedPids).toEqual([4242]);
      expect(forgottenPids).toEqual([]);

      const statuses: Array<ServerQuickTunnelState> = [];
      while (true) {
        const next = yield* Queue.take(observed);
        statuses.push(next);
        if (next.status === "running") break;
      }
      expect(statuses.some((state) => state.status === "starting")).toBe(true);
      expect(statuses.at(-1)).toEqual(running);

      const stopped = yield* service.setEnabled(false);
      expect(stopped).toEqual(DEFAULT_SERVER_QUICK_TUNNEL_STATE);
      yield* Deferred.await(killed);
      expect(forgottenPids).toEqual([4242]);
      expect(yield* Queue.take(observed)).toEqual(DEFAULT_SERVER_QUICK_TUNNEL_STATE);

      yield* Fiber.interrupt(watcher);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses to start when managed policy disallows remote clients", () =>
    Effect.gen(function* () {
      let spawnCount = 0;
      const spawnerLayer = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() => {
          spawnCount += 1;
          return Effect.die("cloudflared must not spawn when disallowed by policy");
        }),
      );

      const service = yield* QuickTunnelService.QuickTunnelService.pipe(
        Effect.provide(
          QuickTunnelService.layer.pipe(
            Layer.provide(serverConfigLayer()),
            Layer.provide(
              ManagedPolicy.layerTest({
                schemaVersion: 1,
                organization: "Acme Corp",
                limits: { clients: ["desktop", "local-browser"] },
              }),
            ),
            Layer.provide(availableRelayClientLayer),
            Layer.provide(RelayClientLedger.layerTest),
            Layer.provide(spawnerLayer),
          ),
        ),
      );

      yield* service.configureTarget({ host: "127.0.0.1", port: 3773 });
      const state = yield* service.setEnabled(true);
      expect(spawnCount).toBe(0);
      expect(state.enabled).toBe(false);
      expect(state.status).toBe("error");
      expect(state.url).toBeNull();
      assert.include(
        state.error ?? "",
        "Acme Corp's policy does not allow remote clients, so Cloudflare Quick Tunnel cannot be turned on.",
      );
    }).pipe(Effect.scoped),
  );

  it.effect("transitions to error state when cloudflared exits unexpectedly", () =>
    Effect.gen(function* () {
      const exitDeferred = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const spawnerLayer = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(77),
              exitCode: Deferred.await(exitDeferred),
              isRunning: Effect.succeed(true),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.empty,
              stderr: Stream.empty,
              all: Stream.make(
                encode("INF |  https://quiet-pine-8.trycloudflare.com  |"),
                encode("ERR connection lost to edge"),
              ),
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            }),
          ),
        ),
      );

      const service = yield* QuickTunnelService.QuickTunnelService.pipe(
        Effect.provide(
          QuickTunnelService.layer.pipe(
            Layer.provide(serverConfigLayer()),
            Layer.provide(ManagedPolicy.layerTest()),
            Layer.provide(availableRelayClientLayer),
            Layer.provide(RelayClientLedger.layerTest),
            Layer.provide(spawnerLayer),
          ),
        ),
      );

      yield* service.configureTarget({ host: "127.0.0.1", port: 3773 });
      const running = yield* service.setEnabled(true);
      expect(running.status).toBe("running");

      const observedError = yield* service.changes.pipe(
        Stream.filter((state) => state.status === "error"),
        Stream.runHead,
        Effect.forkScoped({ startImmediately: true }),
      );

      yield* Deferred.succeed(exitDeferred, ChildProcessSpawner.ExitCode(1));
      const erroredOption = yield* Fiber.join(observedError);
      assert.equal(erroredOption._tag, "Some");
      if (erroredOption._tag === "Some") {
        expect(erroredOption.value.enabled).toBe(true);
        expect(erroredOption.value.status).toBe("error");
        expect(erroredOption.value.url).toBeNull();
        assert.include(erroredOption.value.error ?? "", "connection lost to edge");
      }
    }).pipe(Effect.scoped),
  );

  it.effect("closes the active tunnel cleanly when the service scope closes", () =>
    Effect.gen(function* () {
      let forgotten = false;
      const released = yield* Deferred.make<void>();
      const spawnerLayer = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.acquireRelease(
            Effect.succeed(
              ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(88),
                exitCode: Effect.never,
                isRunning: Effect.succeed(true),
                kill: () => Effect.void,
                unref: Effect.succeed(Effect.void),
                stdin: Sink.drain,
                stdout: Stream.empty,
                stderr: Stream.empty,
                all: Stream.make(encode("INF |  https://warm-oak-5.trycloudflare.com  |")),
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              }),
            ),
            () => Deferred.succeed(released, undefined).pipe(Effect.asVoid),
          ),
        ),
      );

      const ledgerLayer = Layer.succeed(
        RelayClientLedger.RelayClientLedger,
        RelayClientLedger.RelayClientLedger.of({
          track: () =>
            Effect.succeed(
              Effect.sync(() => {
                forgotten = true;
              }),
            ),
        }),
      );

      const serviceScope = yield* Scope.make();
      const context = yield* Layer.buildWithScope(
        QuickTunnelService.layer.pipe(
          Layer.provide(serverConfigLayer({ cloudflareQuickTunnelEnabled: true })),
          Layer.provide(ManagedPolicy.layerTest()),
          Layer.provide(availableRelayClientLayer),
          Layer.provide(ledgerLayer),
          Layer.provide(spawnerLayer),
        ),
        serviceScope,
      );
      const service = Context.get(context, QuickTunnelService.QuickTunnelService);

      yield* service.configureTarget({ host: "127.0.0.1", port: 3773 });
      yield* service.startIfConfigured();
      expect((yield* service.getState()).url).toBe("https://warm-oak-5.trycloudflare.com/");
      expect(forgotten).toBe(false);

      yield* Scope.close(serviceScope, Exit.void);
      yield* Deferred.await(released);
      expect(forgotten).toBe(true);
    }),
  );
});
