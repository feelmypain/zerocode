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
import type * as Scope from "effect/Scope";

import * as ServerConfig from "../config.ts";

export interface DiscordRpcClient {
  readonly sync: (input: DiscordRpcSyncInput) => Effect.Effect<DiscordRpcStatus>;
}

export class DiscordRpcService extends Context.Service<
  DiscordRpcService,
  {
    readonly getState: () => Effect.Effect<DiscordRpcStatus>;
    /**
     * One connected client's say in the presence. It ends with the scope: a browser that goes away
     * cannot switch its presence off, and nobody else could.
     */
    readonly openClient: Effect.Effect<DiscordRpcClient, never, Scope.Scope>;
    readonly reconnect: () => Effect.Effect<DiscordRpcStatus>;
  }
>()("zerocode/discordRpc/DiscordRpcService") {}

export const inertClient: DiscordRpcClient = {
  sync: Effect.fn("DiscordRpcService.sync")(() => Effect.succeed(DEFAULT_DISCORD_RPC_STATUS)),
};

const inert = DiscordRpcService.of({
  getState: Effect.fn("DiscordRpcService.getState")(() =>
    Effect.succeed(DEFAULT_DISCORD_RPC_STATUS),
  ),
  openClient: Effect.succeed(inertClient),
  reconnect: Effect.fn("DiscordRpcService.reconnect")(() =>
    Effect.succeed(DEFAULT_DISCORD_RPC_STATUS),
  ),
});

export const make = Effect.fn("DiscordRpcService.make")(function* (
  options?: DiscordRpcControllerOverrides,
) {
  // The desktop app sets this computer's presence itself, so its switch must be the only one.
  if ((yield* ServerConfig.ServerConfig).mode === "desktop") return inert;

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

  // Clients whose presence is on, the most recent last. That one is shown.
  const enabledClients = new Map<DiscordRpcClient, DiscordRpcSyncInput>();

  const showMostRecent = () => {
    const input = Array.from(enabledClients.values()).at(-1);
    return input ? controller.sync(input.settings, input.context) : controller.disable();
  };

  const openClient = Effect.acquireRelease(
    Effect.sync(() => {
      const client: DiscordRpcClient = {
        sync: Effect.fn("DiscordRpcService.sync")((input: DiscordRpcSyncInput) =>
          Effect.sync(() => {
            enabledClients.delete(client);
            if (input.settings.enabled) enabledClients.set(client, input);
            return showMostRecent();
          }),
        ),
      };
      return client;
    }),
    (client) =>
      Effect.sync(() => {
        if (enabledClients.delete(client)) showMostRecent();
      }),
  );

  const reconnect = Effect.fn("DiscordRpcService.reconnect")(function* () {
    return yield* Effect.promise(() => controller.reconnect());
  });

  return DiscordRpcService.of({
    getState,
    openClient,
    reconnect,
  });
});

export const layer = Layer.effect(DiscordRpcService, make());

export const layerTest = Layer.succeed(DiscordRpcService, inert);
