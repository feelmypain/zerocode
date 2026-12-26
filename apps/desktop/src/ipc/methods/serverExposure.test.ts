import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { DesktopServerExposureStateSchema } from "@zerocode/contracts/ipc";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as DesktopConfig from "../../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopLifecycle from "../../app/DesktopLifecycle.ts";
import * as DesktopManagedPolicy from "../../app/DesktopManagedPolicy.ts";
import * as DesktopShutdown from "../../app/DesktopShutdown.ts";
import * as DesktopState from "../../app/DesktopState.ts";
import * as DesktopNetworkInterfaces from "../../backend/DesktopNetworkInterfaces.ts";
import * as DesktopServerExposure from "../../backend/DesktopServerExposure.ts";
import * as ElectronApp from "../../electron/ElectronApp.ts";
import * as ElectronTheme from "../../electron/ElectronTheme.ts";
import * as DesktopAppSettings from "../../settings/DesktopAppSettings.ts";
import * as DesktopWindow from "../../window/DesktopWindow.ts";
import { setCloudflareQuickTunnelEnabled, setTailscaleServeEnabled } from "./serverExposure.ts";

const decodeServerExposureState = Schema.decodeUnknownEffect(DesktopServerExposureStateSchema);

const invokeSetTailscaleServeEnabled = (input: {
  readonly enabled: boolean;
  readonly port?: number;
}) => setTailscaleServeEnabled.handler(input).pipe(Effect.flatMap(decodeServerExposureState));

const invokeSetCloudflareQuickTunnelEnabled = (input: { readonly enabled: boolean }) =>
  setCloudflareQuickTunnelEnabled.handler(input).pipe(Effect.flatMap(decodeServerExposureState));

const layerUnusedSpawner = Layer.succeed(
  ChildProcessSpawner.ChildProcessSpawner,
  ChildProcessSpawner.make(() =>
    Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.empty,
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    ),
  ),
);

function layerServerExposureIpc(input: {
  readonly baseDir: string;
  readonly relaunchReasons: Array<string>;
  readonly initialSettings?: DesktopAppSettings.DesktopSettings;
}) {
  const env = { ZEROCODE_HOME: input.baseDir };
  const layerEnvironment = DesktopEnvironment.layer({
    dirname: "/repo/apps/desktop/src",
    homeDirectory: input.baseDir,
    platform: "darwin",
    processArch: "x64",
    appVersion: "1.2.3",
    appPath: "/repo",
    isPackaged: true,
    resourcesPath: "/missing/resources",
    runningUnderArm64Translation: false,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, DesktopConfig.layerTest(env)),
    ),
  );

  const layerExposure = DesktopServerExposure.layer.pipe(
    Layer.provideMerge(DesktopAppSettings.layerTest(input.initialSettings)),
    Layer.provideMerge(DesktopManagedPolicy.layerTest()),
    Layer.provideMerge(
      Layer.succeed(DesktopNetworkInterfaces.DesktopNetworkInterfaces, {
        read: Effect.succeed({}),
      }),
    ),
    Layer.provideMerge(layerUnusedSpawner),
    Layer.provideMerge(NodeHttpClient.layerUndici),
    Layer.provideMerge(DesktopConfig.layerTest(env)),
    Layer.provideMerge(layerEnvironment),
    Layer.provideMerge(NodeServices.layer),
  );

  const layerLifecycle = Layer.succeed(
    DesktopLifecycle.DesktopLifecycle,
    DesktopLifecycle.DesktopLifecycle.of({
      relaunch: (reason) =>
        Effect.sync(() => {
          input.relaunchReasons.push(reason);
        }),
      register: () => Effect.void,
    }),
  );

  const layerUnusedLifecycleRuntime = Layer.mergeAll(
    DesktopShutdown.layer,
    DesktopState.layer,
    Layer.mock(DesktopWindow.DesktopWindow, {}),
    Layer.mock(ElectronApp.ElectronApp, {}),
    Layer.mock(ElectronTheme.ElectronTheme, {}),
  );

  return Layer.mergeAll(layerExposure, layerLifecycle, layerUnusedLifecycleRuntime);
}

describe("serverExposure IPC", () => {
  it.effect("relaunches on Tailscale Serve changes only when the setting actually changes", () => {
    const relaunchReasons: Array<string> = [];
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "zerocode-desktop-server-exposure-ipc-test-",
      });

      yield* Effect.gen(function* () {
        const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;
        yield* serverExposure.configureFromSettings({ port: 4173 });

        const enabled = yield* invokeSetTailscaleServeEnabled({ enabled: true, port: 8443 });
        assert.isTrue(enabled.tailscaleServeEnabled);
        assert.equal(enabled.tailscaleServePort, 8443);
        assert.isFalse(enabled.cloudflareQuickTunnelEnabled);
        assert.deepEqual(relaunchReasons, ["tailscale-serve-enabled"]);

        const unchanged = yield* invokeSetTailscaleServeEnabled({ enabled: true, port: 8443 });
        assert.isTrue(unchanged.tailscaleServeEnabled);
        assert.deepEqual(relaunchReasons, ["tailscale-serve-enabled"]);

        const disabled = yield* invokeSetTailscaleServeEnabled({ enabled: false });
        assert.isFalse(disabled.tailscaleServeEnabled);
        assert.deepEqual(relaunchReasons, ["tailscale-serve-enabled", "tailscale-serve-disabled"]);
      }).pipe(Effect.provide(layerServerExposureIpc({ baseDir, relaunchReasons })));
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
  });

  it.effect(
    "toggles Cloudflare Quick Tunnel without relaunching unless disabling active Tailscale Serve",
    () => {
      const relaunchReasons: Array<string> = [];
      return Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "zerocode-desktop-server-exposure-ipc-test-",
        });

        yield* Effect.gen(function* () {
          const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;
          yield* serverExposure.configureFromSettings({ port: 4173 });

          const enabled = yield* invokeSetCloudflareQuickTunnelEnabled({ enabled: true });
          assert.isTrue(enabled.cloudflareQuickTunnelEnabled);
          assert.isFalse(enabled.tailscaleServeEnabled);
          assert.deepEqual(relaunchReasons, []);

          const disabled = yield* invokeSetCloudflareQuickTunnelEnabled({ enabled: false });
          assert.isFalse(disabled.cloudflareQuickTunnelEnabled);
          assert.deepEqual(relaunchReasons, []);

          // Turning on Tailscale Serve relaunches, and switching from Tailscale -> Cloudflare relaunches too.
          yield* invokeSetTailscaleServeEnabled({ enabled: true });
          assert.deepEqual(relaunchReasons, ["tailscale-serve-enabled"]);

          const switched = yield* invokeSetCloudflareQuickTunnelEnabled({ enabled: true });
          assert.isTrue(switched.cloudflareQuickTunnelEnabled);
          assert.isFalse(switched.tailscaleServeEnabled);
          assert.deepEqual(relaunchReasons, [
            "tailscale-serve-enabled",
            "cloudflare-quick-tunnel-enabled",
          ]);

          // Disabling Cloudflare after Tailscale is already off does not trigger a relaunch.
          const turnedOff = yield* invokeSetCloudflareQuickTunnelEnabled({ enabled: false });
          assert.isFalse(turnedOff.cloudflareQuickTunnelEnabled);
          assert.deepEqual(relaunchReasons, [
            "tailscale-serve-enabled",
            "cloudflare-quick-tunnel-enabled",
          ]);
        }).pipe(Effect.provide(layerServerExposureIpc({ baseDir, relaunchReasons })));
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
    },
  );
});
