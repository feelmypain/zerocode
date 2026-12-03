import type { DiscordRpcStatus, DiscordRpcSyncInput } from "@zerocode/contracts/discord-rpc";
import {
  DiscordRpcController,
  type DiscordRpcControllerOverrides,
} from "@zerocode/shared/discordRpcIpc";
import * as HostProcess from "@zerocode/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export class DesktopDiscordRpc extends Context.Service<
  DesktopDiscordRpc,
  {
    readonly getState: Effect.Effect<DiscordRpcStatus>;
    readonly sync: (input: DiscordRpcSyncInput) => Effect.Effect<DiscordRpcStatus>;
    readonly reconnect: Effect.Effect<DiscordRpcStatus>;
    readonly subscribe: (listener: (status: DiscordRpcStatus) => void) => () => void;
  }
>()("@zerocode/desktop/discordRpc/DesktopDiscordRpc") {}

const make = Effect.fn("DesktopDiscordRpc.make")(function* (
  options?: DiscordRpcControllerOverrides,
) {
  const platform = yield* HostProcess.Platform;
  const env = yield* HostProcess.Environment;
  const controller = new DiscordRpcController({
    ...options,
    transport: "desktop",
    pid: process.pid,
    platform,
    env,
  });

  yield* Effect.addFinalizer(() => Effect.sync(() => controller.dispose()));

  const getState = Effect.sync(() => controller.getStatus()).pipe(
    Effect.withSpan("DesktopDiscordRpc.getState"),
  );

  const sync = Effect.fn("DesktopDiscordRpc.sync")(function (input: DiscordRpcSyncInput) {
    return Effect.sync(() => controller.sync(input.settings, input.context));
  });

  const reconnect = Effect.promise(() => controller.reconnect()).pipe(
    Effect.withSpan("DesktopDiscordRpc.reconnect"),
  );

  const subscribe = (listener: (status: DiscordRpcStatus) => void) =>
    controller.subscribe(listener);

  return DesktopDiscordRpc.of({
    getState,
    sync,
    reconnect,
    subscribe,
  });
});

export const layer = Layer.effect(DesktopDiscordRpc, make());
