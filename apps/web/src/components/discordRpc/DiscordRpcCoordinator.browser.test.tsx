import type { DesktopBridge } from "@zerocode/contracts";
import {
  DEFAULT_DISCORD_RPC_STATUS,
  type DiscordRpcSyncInput,
} from "@zerocode/contracts/discord-rpc";
import { type ClientSettings, DEFAULT_CLIENT_SETTINGS } from "@zerocode/contracts/settings";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import {
  __resetClientSettingsPersistenceForTests,
  isClientSettingsHydrated,
} from "../../hooks/useSettings";
import { __resetDiscordRpcStateForTests } from "../../state/discordRpc";
import { DiscordRpcCoordinator } from "./DiscordRpcCoordinator";

/** A desktop app whose saved settings load only once `load` is called. */
function setupDesktop(enabled: boolean) {
  const synced: boolean[] = [];
  const saved = Promise.withResolvers<ClientSettings>();
  __resetClientSettingsPersistenceForTests();
  __resetDiscordRpcStateForTests();
  vi.stubGlobal("desktopBridge", {
    getClientSettings: () => saved.promise,
    setClientSettings: async () => {},
    discordRpc: {
      getState: async () => DEFAULT_DISCORD_RPC_STATUS,
      sync: async ({ settings }: DiscordRpcSyncInput) => {
        synced.push(settings.enabled);
        return DEFAULT_DISCORD_RPC_STATUS;
      },
      reconnect: async () => DEFAULT_DISCORD_RPC_STATUS,
      onStateChange: () => () => {},
    },
  } satisfies Partial<DesktopBridge>);
  return {
    synced,
    load: async () => {
      saved.resolve({
        ...DEFAULT_CLIENT_SETTINGS,
        discordRpc: { ...DEFAULT_CLIENT_SETTINGS.discordRpc, enabled },
      });
      await vi.waitFor(() => expect(isClientSettingsHydrated()).toBe(true));
    },
    [Symbol.dispose]() {
      vi.unstubAllGlobals();
      __resetClientSettingsPersistenceForTests();
      __resetDiscordRpcStateForTests();
    },
  };
}

describe("DiscordRpcCoordinator", () => {
  it("shares nothing at startup when the saved setting is off", async () => {
    using desktop = setupDesktop(false);
    await using _screen = await render(<DiscordRpcCoordinator />, { router: "/" });

    expect(desktop.synced).toEqual([]);
    await desktop.load();
    expect(desktop.synced).toEqual([]);
  });

  it("starts sharing once the saved setting loads as on", async () => {
    using desktop = setupDesktop(true);
    await using _screen = await render(<DiscordRpcCoordinator />, { router: "/" });

    expect(desktop.synced).toEqual([]);
    await desktop.load();
    await vi.waitFor(() => expect(desktop.synced).toEqual([true]));
  });
});
