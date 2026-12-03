import {
  DEFAULT_DISCORD_RPC_STATUS,
  type DiscordRpcStatus,
  type DiscordRpcSyncInput,
} from "@zerocode/contracts";
import {
  DiscordRpcController,
  type DiscordRpcControllerOverrides,
} from "@zerocode/shared/discordRpcIpc";
import * as HostProcess from "@zerocode/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export class DiscordRpcService extends Context.Service<
  DiscordRpcService,
  {
    readonly getState: () => Effect.Effect<DiscordRpcStatus>;
    readonly sync: (input: DiscordRpcSyncInput) => Effect.Effect<DiscordRpcStatus>;
    readonly reconnect: () => Effect.Effect<DiscordRpcStatus>;
  }
>()("zerocode/discordRpc/DiscordRpcService") {}

export const make = Effect.fn("DiscordRpcService.make")(function* (
  options?: DiscordRpcControllerOverrides,
) {
  const platform = yield* HostProcess.Platform;
  const env = yield* HostProcess.Environment;
  const controller = new DiscordRpcController({
    ...options,
    transport: "server",
    pid: process.pid,
    platform,
    env,
  });

  yield* Effect.addFinalizer(() => Effect.sync(() => controller.dispose()));

  const getState = Effect.fn("DiscordRpcService.getState")(function* () {
    return yield* Effect.sync(() => controller.getStatus());
  });

  const sync = Effect.fn("DiscordRpcService.sync")(function* (input: DiscordRpcSyncInput) {
    return yield* Effect.sync(() => controller.sync(input.settings, input.context));
  });

  const reconnect = Effect.fn("DiscordRpcService.reconnect")(function* () {
    return yield* Effect.promise(() => controller.reconnect());
  });

  return DiscordRpcService.of({
    getState,
    sync,
    reconnect,
  });
});

export const layer = Layer.effect(DiscordRpcService, make());

export const layerTest = Layer.succeed(
  DiscordRpcService,
  DiscordRpcService.of({
    getState: Effect.fn("DiscordRpcService.getState")(() =>
      Effect.succeed(DEFAULT_DISCORD_RPC_STATUS),
    ),
    sync: Effect.fn("DiscordRpcService.sync")(() => Effect.succeed(DEFAULT_DISCORD_RPC_STATUS)),
    reconnect: Effect.fn("DiscordRpcService.reconnect")(() =>
      Effect.succeed(DEFAULT_DISCORD_RPC_STATUS),
    ),
  }),
);
