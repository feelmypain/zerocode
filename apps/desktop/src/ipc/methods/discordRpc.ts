import { DiscordRpcStatus, DiscordRpcSyncInput } from "@zerocode/contracts/discord-rpc";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopDiscordRpc from "../../discordRpc/DesktopDiscordRpc.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

export const installDiscordRpcEventForwarding = Effect.fn(
  "desktop.ipc.discordRpc.installEventForwarding",
)(function* () {
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const discordRpc = yield* DesktopDiscordRpc.DesktopDiscordRpc;
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());

  yield* Effect.acquireRelease(
    Effect.sync(() =>
      discordRpc.subscribe((status) => {
        void runPromise(
          electronWindow
            .sendAll(IpcChannels.DISCORD_RPC_STATE_CHANGE_CHANNEL, status)
            .pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.void
                  : Effect.logWarning("Failed to forward Discord RPC status update", { cause }),
              ),
            ),
        );
      }),
    ),
    (unsubscribe) => Effect.sync(unsubscribe),
  );
});

export const getDiscordRpcState = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.DISCORD_RPC_GET_STATE_CHANNEL,
  payload: Schema.Void,
  result: DiscordRpcStatus,
  handler: Effect.fn("desktop.ipc.discordRpc.getState")(function* () {
    return yield* (yield* DesktopDiscordRpc.DesktopDiscordRpc).getState;
  }),
});

export const syncDiscordRpc = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.DISCORD_RPC_SYNC_CHANNEL,
  payload: DiscordRpcSyncInput,
  result: DiscordRpcStatus,
  handler: Effect.fn("desktop.ipc.discordRpc.sync")(function* (input) {
    return yield* (yield* DesktopDiscordRpc.DesktopDiscordRpc).sync(input);
  }),
});

export const reconnectDiscordRpc = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.DISCORD_RPC_RECONNECT_CHANNEL,
  payload: Schema.Void,
  result: DiscordRpcStatus,
  handler: Effect.fn("desktop.ipc.discordRpc.reconnect")(function* () {
    return yield* (yield* DesktopDiscordRpc.DesktopDiscordRpc).reconnect;
  }),
});
