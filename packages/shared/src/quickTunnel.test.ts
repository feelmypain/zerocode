import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";
import { describe, expect, it } from "@effect/vitest";

import { isTryCloudflareHost } from "./hostClassification.ts";
import {
  buildCloudflareQuickTunnelArgs,
  extractQuickTunnelDiagnostic,
  extractTryCloudflareUrl,
  resolveCloudflaredForQuickTunnel,
  startCloudflareQuickTunnel,
} from "./quickTunnel.ts";
import * as RelayClient from "./relayClient.ts";

describe("quickTunnel", () => {
  it("recognizes try.cloudflare.com hosts and extracts normalized HTTPS tunnel URLs", () => {
    expect(isTryCloudflareHost("amber-fox-123.trycloudflare.com")).toBe(true);
    expect(isTryCloudflareHost("AMBER-FOX.TRYCLOUDFLARE.COM.")).toBe(true);
    expect(isTryCloudflareHost("trycloudflare.com")).toBe(false);
    expect(isTryCloudflareHost("example.com")).toBe(false);

    expect(
      extractTryCloudflareUrl(
        "2026-12-03T13:00:00Z INF |  https://quiet-river-42.trycloudflare.com  |",
      ),
    ).toBe("https://quiet-river-42.trycloudflare.com/");
    expect(
      extractTryCloudflareUrl("Visit https://Mixed-Case.TryCloudflare.com/pair#token=abc"),
    ).toBe("https://mixed-case.trycloudflare.com/");
    expect(extractTryCloudflareUrl("https://not-quick.example.com")).toBeNull();
    expect(extractTryCloudflareUrl("INF Starting tunnel")).toBeNull();
  });

  it("builds cloudflared quick tunnel arguments cleanly", () => {
    expect(buildCloudflareQuickTunnelArgs("http://127.0.0.1:3773")).toEqual([
      "tunnel",
      "--no-autoupdate",
      "--loglevel",
      "info",
      "--url",
      "http://127.0.0.1:3773",
    ]);
    expect(buildCloudflareQuickTunnelArgs("http://localhost:5733", { protocol: "http2" })).toEqual([
      "tunnel",
      "--no-autoupdate",
      "--loglevel",
      "info",
      "--protocol",
      "http2",
      "--url",
      "http://localhost:5733",
    ]);
  });

  it("extracts diagnostic error lines from stderr output", () => {
    expect(
      extractQuickTunnelDiagnostic([
        "INF Starting tunnel",
        "ERR failed to request quick Tunnel: context deadline exceeded",
      ]),
    ).toBe("ERR failed to request quick Tunnel: context deadline exceeded");
    expect(extractQuickTunnelDiagnostic([])).toBeUndefined();
  });

  it.effect(
    "starts a scoped quick tunnel, extracts its URL, and stops cleanly when scope closes",
    () =>
      Effect.gen(function* () {
        let trackedPid: number | null = null;
        let forgotPid = false;
        const lines = [
          "2026-12-03T13:00:00Z INF Requesting new quick Tunnel on trycloudflare.com...",
          "2026-12-03T13:00:01Z INF +------------------------------------------------------------+",
          "2026-12-03T13:00:01Z INF |  https://sunny-cedar-99.trycloudflare.com                  |",
        ];
        const encoder = new TextEncoder();
        const fakeSpawner = Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.succeed({
              pid: 12345 as ChildProcessSpawner.ProcessId,
              exitCode: Effect.never,
              isRunning: Effect.succeed(true),
              kill: () => Effect.void,
              stdin: undefined as never,
              stdout: Stream.empty,
              stderr: Stream.empty,
              all: Stream.fromIterable(lines.map((line) => encoder.encode(`${line}\n`))),
            } as unknown as ChildProcessSpawner.ChildProcessHandle),
          ),
        );

        const tunnelScope = yield* Scope.make();
        const tunnel = yield* startCloudflareQuickTunnel({
          executablePath: "/usr/local/bin/cloudflared",
          targetUrl: "http://127.0.0.1:3773",
          onPid: (pid) =>
            Effect.sync(() => {
              trackedPid = pid;
              return Effect.sync(() => {
                forgotPid = true;
              });
            }),
        }).pipe(Scope.provide(tunnelScope), Effect.provide(fakeSpawner));

        expect(tunnel.url).toBe("https://sunny-cedar-99.trycloudflare.com/");
        expect(tunnel.host).toBe("sunny-cedar-99.trycloudflare.com");
        expect(tunnel.pid).toBe(12345);
        expect(trackedPid).toBe(12345);
        expect(forgotPid).toBe(false);

        yield* Scope.close(tunnelScope, Exit.void);
        expect(forgotPid).toBe(true);
      }),
  );

  it.effect(
    "fails fast with QuickTunnelStartError when cloudflared exits before printing a URL",
    () =>
      Effect.gen(function* () {
        const encoder = new TextEncoder();
        const fakeSpawner = Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.succeed({
              pid: 99 as ChildProcessSpawner.ProcessId,
              exitCode: Effect.succeed(1 as ChildProcessSpawner.ExitCode),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              stdin: undefined as never,
              stdout: Stream.empty,
              stderr: Stream.empty,
              all: Stream.make(encoder.encode("ERR failed to connect to edge\n")),
            } as unknown as ChildProcessSpawner.ChildProcessHandle),
          ),
        );

        const failure = yield* startCloudflareQuickTunnel({
          executablePath: "/usr/local/bin/cloudflared",
          targetUrl: "http://127.0.0.1:3773",
        }).pipe(Effect.scoped, Effect.provide(fakeSpawner), Effect.flip);

        expect(failure._tag).toBe("QuickTunnelStartError");
        expect(failure.message).toContain("failed to connect to edge");
      }),
  );

  it.effect("resolves or installs cloudflared via RelayClient", () =>
    Effect.gen(function* () {
      let installed = false;
      const layer = Layer.succeed(
        RelayClient.RelayClient,
        RelayClient.RelayClient.of({
          resolve: Effect.succeed({
            status: "missing",
            version: RelayClient.CLOUDFLARED_VERSION,
          }),
          install: Effect.sync(() => {
            installed = true;
            return {
              status: "available" as const,
              executablePath: "/managed/cloudflared",
              source: "managed" as const,
              version: RelayClient.CLOUDFLARED_VERSION,
            };
          }),
          installWithProgress: () => Effect.die("unused"),
          pruneManagedVersions: Effect.void,
        }),
      );

      const missing = yield* resolveCloudflaredForQuickTunnel({ autoInstall: false }).pipe(
        Effect.provide(layer),
        Effect.flip,
      );
      expect(missing._tag).toBe("QuickTunnelUnavailableError");
      expect(missing.reason).toBe("missing");
      expect(installed).toBe(false);

      const ready = yield* resolveCloudflaredForQuickTunnel({ autoInstall: true }).pipe(
        Effect.provide(layer),
      );
      expect(installed).toBe(true);
      expect(ready.executablePath).toBe("/managed/cloudflared");
    }),
  );
});
