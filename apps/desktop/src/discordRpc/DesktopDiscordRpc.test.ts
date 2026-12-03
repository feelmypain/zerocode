import {
  DEFAULT_DISCORD_RPC_SETTINGS,
  DEFAULT_DISCORD_RPC_STATUS,
  type DiscordRpcPresenceContext,
  type DiscordRpcStatus,
} from "@zerocode/contracts/discord-rpc";
import { DiscordRpcController } from "@zerocode/shared/discordRpcIpc";
import * as HostProcess from "@zerocode/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import { assert, describe, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

vi.mock("electron", () => ({}));

import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as IpcChannels from "../ipc/channels.ts";
import { installDiscordRpcEventForwarding } from "../ipc/methods/discordRpc.ts";
import * as DesktopDiscordRpc from "./DesktopDiscordRpc.ts";

const SAMPLE_CONTEXT: DiscordRpcPresenceContext = {
  projectName: "ZeroCode",
  threadTitle: "Desktop Discord RPC",
  branch: "main",
  providerName: "Claude",
  modelName: "claude-sonnet-4",
  agentStatus: "working",
  isSuperProject: false,
  superProjectCount: 1,
  isEphemeralThread: false,
  isWindowFocused: true,
  isUserIdle: false,
  sessionStartedAtMs: 1_700_000_000_000,
  threadStartedAtMs: null,
  turnStartedAtMs: null,
};

const testHostLayer = Layer.mergeAll(
  Layer.succeed(HostProcess.Platform, "linux"),
  Layer.succeed(HostProcess.Environment, {}),
);

const testDiscordRpcLayer = DesktopDiscordRpc.layer.pipe(Layer.provide(testHostLayer));

describe("DesktopDiscordRpc", () => {
  it.effect("reports initial desktop state and handles disabled and missing_client_id syncs", () =>
    Effect.gen(function* () {
      const discordRpc = yield* DesktopDiscordRpc.DesktopDiscordRpc;
      const updates: DiscordRpcStatus[] = [];
      const unsubscribe = discordRpc.subscribe((status) => {
        updates.push(status);
      });

      const initial = yield* discordRpc.getState;
      assert.deepEqual(initial, {
        ...DEFAULT_DISCORD_RPC_STATUS,
        connectionState: "disabled",
        transport: "desktop",
      });

      const missingClientId = yield* discordRpc.sync({
        settings: {
          ...DEFAULT_DISCORD_RPC_SETTINGS,
          enabled: true,
          clientId: "invalid",
        },
        context: SAMPLE_CONTEXT,
      });
      assert.equal(missingClientId.connectionState, "missing_client_id");
      assert.equal(missingClientId.transport, "desktop");
      assert.deepEqual(yield* discordRpc.getState, missingClientId);

      const reconnectedMissing = yield* discordRpc.reconnect;
      assert.equal(reconnectedMissing.connectionState, "missing_client_id");

      const disabled = yield* discordRpc.sync({
        settings: {
          ...DEFAULT_DISCORD_RPC_SETTINGS,
          enabled: false,
          clientId: "",
        },
        context: SAMPLE_CONTEXT,
      });
      assert.equal(disabled.connectionState, "disabled");
      assert.equal(disabled.transport, "desktop");
      assert.deepEqual(yield* discordRpc.getState, disabled);

      const reconnectedDisabled = yield* discordRpc.reconnect;
      assert.equal(reconnectedDisabled.connectionState, "disabled");

      assert.deepEqual(
        updates.map((status) => status.connectionState),
        ["missing_client_id", "disabled"],
      );

      unsubscribe();
      yield* discordRpc.sync({
        settings: {
          ...DEFAULT_DISCORD_RPC_SETTINGS,
          enabled: true,
          clientId: "invalid",
        },
        context: SAMPLE_CONTEXT,
      });
      assert.equal(updates.length, 2);
    }).pipe(Effect.provide(testDiscordRpcLayer)),
  );

  it.effect("disposes the underlying controller when its layer scope closes", () =>
    Effect.gen(function* () {
      using disposeSpy = vi.spyOn(DiscordRpcController.prototype, "dispose");
      const scope = yield* Scope.make();
      const context = yield* Layer.buildWithScope(testDiscordRpcLayer, scope);
      const discordRpc = Context.get(context, DesktopDiscordRpc.DesktopDiscordRpc);

      const updates: DiscordRpcStatus[] = [];
      discordRpc.subscribe((status) => {
        updates.push(status);
      });

      assert.equal(disposeSpy.mock.calls.length, 0);

      yield* Scope.close(scope, Exit.void);

      assert.equal(disposeSpy.mock.calls.length, 1);

      const afterDispose = yield* discordRpc.sync({
        settings: {
          ...DEFAULT_DISCORD_RPC_SETTINGS,
          enabled: true,
          clientId: "",
        },
        context: SAMPLE_CONTEXT,
      });
      assert.equal(afterDispose.connectionState, "disabled");
      assert.equal(updates.length, 0);
    }),
  );

  it.effect("forwards status updates to open windows and unsubscribes on scope close", () =>
    Effect.gen(function* () {
      const forwarded = yield* Queue.unbounded<{
        readonly channel: string;
        readonly state: DiscordRpcStatus;
      }>();
      const windowLayer = Layer.mock(ElectronWindow.ElectronWindow, {
        sendAll: (channel, ...args) =>
          Queue.offer(forwarded, {
            channel,
            state: args[0] as DiscordRpcStatus,
          }).pipe(Effect.asVoid),
      });
      const discordRpc = yield* DesktopDiscordRpc.DesktopDiscordRpc;
      const forwardScope = yield* Scope.make();

      yield* installDiscordRpcEventForwarding().pipe(
        Scope.provide(forwardScope),
        Effect.provide(windowLayer),
      );

      yield* discordRpc.sync({
        settings: {
          ...DEFAULT_DISCORD_RPC_SETTINGS,
          enabled: true,
          clientId: "invalid",
        },
        context: SAMPLE_CONTEXT,
      });

      const first = yield* Queue.take(forwarded);
      assert.equal(first.channel, IpcChannels.DISCORD_RPC_STATE_CHANGE_CHANNEL);
      assert.equal(first.state.connectionState, "missing_client_id");
      assert.equal(first.state.transport, "desktop");

      yield* Scope.close(forwardScope, Exit.void);

      yield* discordRpc.sync({
        settings: {
          ...DEFAULT_DISCORD_RPC_SETTINGS,
          enabled: false,
          clientId: "",
        },
        context: SAMPLE_CONTEXT,
      });
      assert.isTrue(Option.isNone(yield* Queue.poll(forwarded)));
    }).pipe(Effect.provide(testDiscordRpcLayer)),
  );
});
