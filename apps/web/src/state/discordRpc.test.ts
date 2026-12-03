import {
  DEFAULT_DISCORD_RPC_SETTINGS,
  DEFAULT_DISCORD_RPC_STATUS,
  type DiscordRpcPresenceContext,
  type DiscordRpcStatus,
} from "@zerocode/contracts/discord-rpc";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  __resetDiscordRpcStateForTests,
  discordRpcStatusAtom,
  reconnectDiscordRpc,
  refreshDiscordRpcState,
  syncDiscordRpcPresence,
} from "./discordRpc";

const SAMPLE_CONTEXT: DiscordRpcPresenceContext = {
  projectName: "ZeroCode",
  threadTitle: "Refactor Discord RPC",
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

function stubDesktopDiscordRpc(bridge: {
  readonly getState: () => Promise<DiscordRpcStatus>;
  readonly sync: () => Promise<DiscordRpcStatus>;
  readonly reconnect: () => Promise<DiscordRpcStatus>;
  readonly onStateChange: (listener: (state: DiscordRpcStatus) => void) => () => void;
}) {
  vi.stubGlobal("window", {
    desktopBridge: {
      discordRpc: bridge,
    },
  });
}

describe("discordRpc web transport state", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    __resetDiscordRpcStateForTests();
  });

  it("publishes transport 'none' when neither desktop bridge nor connected server is available", async () => {
    const status = await refreshDiscordRpcState(null);
    expect(status.transport).toBe("none");
    expect(status.connectionState).toBe("disabled");
    expect(appAtomRegistry.get(discordRpcStatusAtom)).toEqual(status);
  });

  it("routes desktop bridge calls, suppresses errors when disabled, and drops stale out-of-order responses", async () => {
    let resolveSlowRefresh: ((status: DiscordRpcStatus) => void) | undefined;
    const connectedStatus: DiscordRpcStatus = {
      ...DEFAULT_DISCORD_RPC_STATUS,
      connectionState: "connected",
      transport: "desktop",
      discordUsername: "alice",
    };

    stubDesktopDiscordRpc({
      getState: () =>
        new Promise<DiscordRpcStatus>((resolve) => {
          resolveSlowRefresh = resolve;
        }),
      sync: () => Promise.resolve(connectedStatus),
      reconnect: () => Promise.reject(new Error("Pipe disconnected")),
      onStateChange: () => () => undefined,
    });

    const slowRefreshPromise = refreshDiscordRpcState(null);
    const newerSyncStatus = await syncDiscordRpcPresence(
      { ...DEFAULT_DISCORD_RPC_SETTINGS, enabled: true, clientId: "123456789012345678" },
      SAMPLE_CONTEXT,
      null,
    );
    expect(newerSyncStatus).toEqual(connectedStatus);
    expect(appAtomRegistry.get(discordRpcStatusAtom)).toEqual(connectedStatus);

    resolveSlowRefresh?.({
      ...DEFAULT_DISCORD_RPC_STATUS,
      connectionState: "discord_not_found",
      transport: "desktop",
    });
    await slowRefreshPromise;
    expect(appAtomRegistry.get(discordRpcStatusAtom)).toEqual(connectedStatus);

    const reconnectFailure = await reconnectDiscordRpc(null);
    expect(reconnectFailure.connectionState).toBe("error");
    expect(reconnectFailure.transport).toBe("desktop");
    expect(reconnectFailure.lastError).toBe("Pipe disconnected");

    stubDesktopDiscordRpc({
      getState: () => Promise.resolve(DEFAULT_DISCORD_RPC_STATUS),
      sync: () => Promise.reject(new Error("Transient failure")),
      reconnect: () => Promise.resolve(DEFAULT_DISCORD_RPC_STATUS),
      onStateChange: () => () => undefined,
    });
    const disabledSync = await syncDiscordRpcPresence(
      { ...DEFAULT_DISCORD_RPC_SETTINGS, enabled: false },
      SAMPLE_CONTEXT,
      null,
    );
    expect(disabledSync.connectionState).toBe("disabled");
    expect(disabledSync.lastError).toBeNull();
  });
});
