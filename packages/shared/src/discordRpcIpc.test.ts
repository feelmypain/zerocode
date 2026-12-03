// @effect-diagnostics nodeBuiltinImport:off -- Mock Discord IPC server test binds a local net.Server pipe/socket directly.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  DEFAULT_DISCORD_RPC_SETTINGS,
  type DiscordRpcPresenceContext,
} from "@zerocode/contracts/discord-rpc";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  DISCORD_IPC_OP_FRAME,
  DISCORD_IPC_OP_HANDSHAKE,
  DISCORD_IPC_OP_PING,
  DISCORD_IPC_OP_PONG,
  DiscordIpcFrameParser,
  DiscordRpcController,
  encodeDiscordIpcFrame,
  getDiscordIpcSocketCandidates,
  prioritizeDiscordIpcCandidates,
  type DiscordIpcFrame,
} from "./discordRpcIpc.ts";

const SAMPLE_CONTEXT: DiscordRpcPresenceContext = {
  projectName: "ZeroCode",
  threadTitle: "Build Discord RPC",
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

const IS_WINDOWS_HOST = NodePath.sep === "\\";

function makeTempSocketPath(): string {
  const id = NodeCrypto.randomUUID();
  if (IS_WINDOWS_HOST) {
    return `\\\\?\\pipe\\zerocode-discord-rpc-test-${id}`;
  }
  return NodePath.join(NodeOS.tmpdir(), `zc-discord-rpc-${id}.sock`);
}

describe("discordRpcIpc", () => {
  const cleanupFns: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanupFns.length > 0) {
      const fn = cleanupFns.pop();
      await fn?.();
    }
  });

  it("resolves and prioritizes socket candidates for Windows, macOS, and Linux", () => {
    const win = getDiscordIpcSocketCandidates("win32", {});
    expect(win).toHaveLength(10);
    expect(win[0]).toEqual({ slot: 0, path: "\\\\?\\pipe\\discord-ipc-0" });

    const prioritized = prioritizeDiscordIpcCandidates(win, "\\\\?\\pipe\\discord-ipc-3");
    expect(prioritized[0]).toEqual({ slot: 3, path: "\\\\?\\pipe\\discord-ipc-3" });
    expect(prioritized[1]).toEqual({ slot: 0, path: "\\\\?\\pipe\\discord-ipc-0" });
    expect(prioritized).toHaveLength(10);

    const linux = getDiscordIpcSocketCandidates("linux", { XDG_RUNTIME_DIR: "/run/user/1000" });
    expect(linux.map((c) => c.path)).toContain("/run/user/1000/discord-ipc-0");
    expect(linux.map((c) => c.path)).toContain(
      "/run/user/1000/app/com.discordapp.Discord/discord-ipc-0",
    );
    expect(linux.map((c) => c.path)).toContain("/run/user/1000/snap.discord/discord-ipc-0");

    const mac = getDiscordIpcSocketCandidates("darwin", { TMPDIR: "/var/folders/tmp" });
    expect(mac.map((c) => c.path)).toContain("/var/folders/tmp/discord-ipc-0");
  });

  it("encodes and parses fragmented and coalesced binary IPC frames", () => {
    const f1 = encodeDiscordIpcFrame(DISCORD_IPC_OP_HANDSHAKE, { v: 1, client_id: "123" });
    const f2 = encodeDiscordIpcFrame(DISCORD_IPC_OP_FRAME, { cmd: "SET_ACTIVITY" });
    const combined = Buffer.concat([f1, f2]);

    const parser = new DiscordIpcFrameParser();
    expect(parser.push(combined.subarray(0, 5))).toEqual([]);
    expect(parser.push(combined.subarray(5, f1.length + 10))).toEqual([
      { op: DISCORD_IPC_OP_HANDSHAKE, payload: { v: 1, client_id: "123" } },
    ]);
    expect(parser.push(combined.subarray(f1.length + 10))).toEqual([
      { op: DISCORD_IPC_OP_FRAME, payload: { cmd: "SET_ACTIVITY" } },
    ]);
  });

  it("handshakes, sets activity, deduplicates unchanged activity, answers PING, and clears on disable", async () => {
    const socketPath = makeTempSocketPath();
    const receivedFrames: DiscordIpcFrame[] = [];
    const frameWaiters: Array<{
      readonly predicate: (frame: DiscordIpcFrame) => boolean;
      readonly resolve: (frame: DiscordIpcFrame) => void;
    }> = [];
    let serverSocket: NodeNet.Socket | null = null;

    const waitForFrame = (
      predicate: (frame: DiscordIpcFrame) => boolean,
    ): Promise<DiscordIpcFrame> => {
      const existing = receivedFrames.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve) => {
        frameWaiters.push({ predicate, resolve });
      });
    };

    const server = NodeNet.createServer((socket) => {
      serverSocket = socket;
      const parser = new DiscordIpcFrameParser();
      socket.on("data", (chunk: Buffer) => {
        for (const frame of parser.push(chunk)) {
          receivedFrames.push(frame);
          for (let index = frameWaiters.length - 1; index >= 0; index -= 1) {
            const waiter = frameWaiters[index]!;
            if (waiter.predicate(frame)) {
              frameWaiters.splice(index, 1);
              waiter.resolve(frame);
            }
          }
          if (frame.op === DISCORD_IPC_OP_HANDSHAKE) {
            socket.write(
              encodeDiscordIpcFrame(DISCORD_IPC_OP_FRAME, {
                cmd: "DISPATCH",
                evt: "READY",
                data: {
                  user: {
                    id: "999000111222333444",
                    username: "alice_dev",
                    global_name: "Alice",
                  },
                },
              }),
            );
          }
        }
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => resolve());
    });
    cleanupFns.push(async () => {
      serverSocket?.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (!IS_WINDOWS_HOST && NodeFS.existsSync(socketPath)) {
        NodeFS.unlinkSync(socketPath);
      }
    });

    const controller = new DiscordRpcController({
      transport: "desktop",
      pid: 4242,
      socketCandidates: [{ slot: 0, path: socketPath }],
      debounceMs: 0,
      reconnectBackoffMs: [50],
    });
    cleanupFns.push(() => controller.dispose());

    const setActivityPromise = waitForFrame(
      (frame) =>
        frame.op === DISCORD_IPC_OP_FRAME &&
        (frame.payload as { readonly cmd?: string })?.cmd === "SET_ACTIVITY",
    );

    const enabledSettings = {
      ...DEFAULT_DISCORD_RPC_SETTINGS,
      enabled: true,
      showProjectName: true,
      clientId: "123456789012345678",
    };
    controller.sync(enabledSettings, SAMPLE_CONTEXT);

    const setActivityFrame = await setActivityPromise;

    const connectedStatus = controller.getStatus();
    expect(connectedStatus.connectionState).toBe("connected");
    expect(connectedStatus.discordUsername).toBe("Alice");
    expect(connectedStatus.discordUserId).toBe("999000111222333444");
    expect(connectedStatus.ipcSlot).toBe(0);
    expect(connectedStatus.activeActivity?.details).toBe("Working on ZeroCode");

    expect(receivedFrames[0]).toEqual({
      op: DISCORD_IPC_OP_HANDSHAKE,
      payload: { v: 1, client_id: "123456789012345678" },
    });
    expect(
      (setActivityFrame.payload as { readonly args?: { readonly pid?: number } })?.args?.pid,
    ).toBe(4242);

    // Syncing again with an unchanged resolved activity (e.g. hidden thread title changed) should not resend SET_ACTIVITY.
    const setActivityCountBefore = receivedFrames.filter(
      (frame) =>
        frame.op === DISCORD_IPC_OP_FRAME &&
        (frame.payload as { readonly cmd?: string })?.cmd === "SET_ACTIVITY",
    ).length;
    controller.sync(enabledSettings, {
      ...SAMPLE_CONTEXT,
      threadTitle: "Different hidden thread title",
    });

    // Verify PING -> PONG roundtrip (also flushes the socket stream before asserting SET_ACTIVITY count).
    const pongPromise = waitForFrame((frame) => frame.op === DISCORD_IPC_OP_PONG);
    serverSocket!.write(encodeDiscordIpcFrame(DISCORD_IPC_OP_PING, { hello: "ping" }));
    const pongFrame = await pongPromise;
    expect(pongFrame.payload).toEqual({ hello: "ping" });

    const setActivityCountAfter = receivedFrames.filter(
      (frame) =>
        frame.op === DISCORD_IPC_OP_FRAME &&
        (frame.payload as { readonly cmd?: string })?.cmd === "SET_ACTIVITY",
    ).length;
    expect(setActivityCountAfter).toBe(setActivityCountBefore);

    // Disabling sends a clear activity frame (activity: null) and disconnects cleanly.
    const clearPromise = waitForFrame(
      (frame) =>
        frame.op === DISCORD_IPC_OP_FRAME &&
        (
          frame.payload as {
            readonly cmd?: string;
            readonly args?: { readonly activity?: unknown };
          }
        )?.cmd === "SET_ACTIVITY" &&
        (frame.payload as { readonly args?: { readonly activity?: unknown } })?.args?.activity ===
          null,
    );
    controller.sync(
      {
        ...DEFAULT_DISCORD_RPC_SETTINGS,
        enabled: false,
        clientId: "123456789012345678",
      },
      SAMPLE_CONTEXT,
    );
    expect(controller.getStatus().connectionState).toBe("disabled");
    await clearPromise;
  });

  it("prioritizes the last connected IPC slot first on reconnect", async () => {
    const deadSocketPath = makeTempSocketPath();
    const liveSocketPath = makeTempSocketPath();
    const attemptedPaths: string[] = [];
    const serverSockets: NodeNet.Socket[] = [];

    const server = NodeNet.createServer((socket) => {
      serverSockets.push(socket);
      const parser = new DiscordIpcFrameParser();
      socket.on("data", (chunk: Buffer) => {
        for (const frame of parser.push(chunk)) {
          if (frame.op === DISCORD_IPC_OP_HANDSHAKE) {
            socket.write(
              encodeDiscordIpcFrame(DISCORD_IPC_OP_FRAME, {
                cmd: "DISPATCH",
                evt: "READY",
                data: { user: { id: "1", username: "bob" } },
              }),
            );
          }
        }
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(liveSocketPath, () => resolve());
    });
    cleanupFns.push(async () => {
      for (const socket of serverSockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (!IS_WINDOWS_HOST && NodeFS.existsSync(liveSocketPath)) {
        NodeFS.unlinkSync(liveSocketPath);
      }
    });

    const controller = new DiscordRpcController({
      transport: "desktop",
      socketCandidates: [
        { slot: 0, path: deadSocketPath },
        { slot: 1, path: liveSocketPath },
      ],
      debounceMs: 0,
      connectSocket: (path) => {
        attemptedPaths.push(path);
        return NodeNet.createConnection(path);
      },
    });
    cleanupFns.push(() => controller.dispose());

    const connectedPromise = new Promise<void>((resolve) => {
      const unsubscribe = controller.subscribe((status) => {
        if (status.connectionState === "connected") {
          unsubscribe();
          resolve();
        }
      });
    });

    controller.sync(
      {
        ...DEFAULT_DISCORD_RPC_SETTINGS,
        enabled: true,
        clientId: "123456789012345678",
      },
      SAMPLE_CONTEXT,
    );
    await connectedPromise;
    expect(attemptedPaths).toEqual([deadSocketPath, liveSocketPath]);

    attemptedPaths.length = 0;
    const reconnected = await controller.reconnect();
    expect(reconnected.connectionState).toBe("connected");
    expect(reconnected.ipcSlot).toBe(1);
    expect(attemptedPaths).toEqual([liveSocketPath]);
  });

  it("uses the built-in ZeroCode Application ID in the handshake when clientId is blank", async () => {
    const socketPath = makeTempSocketPath();
    let handshakePayload: unknown = null;
    let serverSocket: NodeNet.Socket | null = null;
    let resolveHandshake!: () => void;
    const handshakeReceived = new Promise<void>((resolve) => {
      resolveHandshake = resolve;
    });

    const server = NodeNet.createServer((socket) => {
      serverSocket = socket;
      const parser = new DiscordIpcFrameParser();
      socket.on("data", (chunk: Buffer) => {
        for (const frame of parser.push(chunk)) {
          if (frame.op === DISCORD_IPC_OP_HANDSHAKE) {
            handshakePayload = frame.payload;
            socket.write(
              encodeDiscordIpcFrame(DISCORD_IPC_OP_FRAME, {
                cmd: "DISPATCH",
                evt: "READY",
                data: { user: { id: "1", username: "zc", global_name: "ZeroCode User" } },
              }),
            );
            resolveHandshake();
          }
        }
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => resolve());
    });
    cleanupFns.push(async () => {
      serverSocket?.destroy();
      await new Promise<void>((done) => server.close(() => done()));
      if (!IS_WINDOWS_HOST && NodeFS.existsSync(socketPath)) {
        NodeFS.unlinkSync(socketPath);
      }
    });

    const controller = new DiscordRpcController({
      transport: "desktop",
      socketCandidates: [{ slot: 0, path: socketPath }],
      debounceMs: 0,
    });
    cleanupFns.push(() => controller.dispose());

    controller.sync(
      { ...DEFAULT_DISCORD_RPC_SETTINGS, enabled: true, clientId: "" },
      SAMPLE_CONTEXT,
    );
    await handshakeReceived;
    expect(handshakePayload).toEqual({ v: 1, client_id: "1578109025998868490" });
  });

  it("reports missing_client_id when enabled with an invalid custom Application ID", () => {
    const controller = new DiscordRpcController({
      transport: "server",
      socketCandidates: [],
    });
    const status = controller.sync(
      { ...DEFAULT_DISCORD_RPC_SETTINGS, enabled: true, clientId: "invalid" },
      SAMPLE_CONTEXT,
    );
    expect(status.connectionState).toBe("missing_client_id");
    controller.dispose();
  });
});
