// @effect-diagnostics nodeBuiltinImport:off -- Mock Discord IPC server test binds a local net.Server pipe/socket directly.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_DISCORD_RPC_SETTINGS,
  DEFAULT_DISCORD_RPC_STATUS,
  type DiscordRpcPresenceContext,
} from "@zerocode/contracts";
import {
  DISCORD_IPC_OP_FRAME,
  DISCORD_IPC_OP_HANDSHAKE,
  DiscordIpcFrameParser,
  encodeDiscordIpcFrame,
  type DiscordIpcFrame,
} from "@zerocode/shared/discordRpcIpc";
import * as HostProcess from "@zerocode/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";

import * as ServerConfig from "../config.ts";
import * as DiscordRpcService from "./DiscordRpcService.ts";

const SAMPLE_CONTEXT: DiscordRpcPresenceContext = {
  projectName: "ZeroCode",
  threadTitle: "Wire Discord RPC",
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
    return `\\\\?\\pipe\\zerocode-discord-rpc-service-test-${id}`;
  }
  return NodePath.join(NodeOS.tmpdir(), `zc-discord-rpc-service-${id}.sock`);
}

const layerConfig = (mode: ServerConfig.RuntimeMode) =>
  Layer.effect(
    ServerConfig.ServerConfig,
    ServerConfig.ServerConfig.useSync((config) => ({ ...config, mode })),
  ).pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "zerocode-discord-rpc-" })),
    Layer.provide(NodeServices.layer),
  );

/** Answers handshakes like Discord does, and reports each presence it is told to show or clear. */
const fakeDiscord = Effect.gen(function* () {
  const path = makeTempSocketPath();
  const events = yield* Queue.unbounded<string | null>();
  const sockets = new Set<NodeNet.Socket>();
  yield* Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<NodeNet.Server>((resolve, reject) => {
          const server = NodeNet.createServer((socket) => {
            sockets.add(socket);
            const parser = new DiscordIpcFrameParser();
            socket.on("data", (chunk: Buffer) => {
              for (const frame of parser.push(chunk)) {
                if (frame.op === DISCORD_IPC_OP_HANDSHAKE) {
                  socket.write(
                    encodeDiscordIpcFrame(DISCORD_IPC_OP_FRAME, {
                      cmd: "DISPATCH",
                      evt: "READY",
                      data: { user: { id: "1", username: "tester" } },
                    }),
                  );
                  continue;
                }
                const { args } = frame.payload as {
                  readonly args: { readonly activity: { readonly details?: string } | null };
                };
                Queue.offerUnsafe(events, args.activity?.details ?? null);
              }
            });
          });
          server.once("error", reject);
          server.listen(path, () => resolve(server));
        }),
    ),
    (server) =>
      Effect.promise(async () => {
        for (const socket of sockets) socket.destroy();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }),
  );
  return {
    options: { socketCandidates: [{ slot: 0, path }], debounceMs: 0, reconnectBackoffMs: [50] },
    /** The next presence shown, or null when it is cleared. */
    next: Queue.take(events),
    connections: () => sockets.size,
  };
});

const presence = (projectName: string, enabled = true) => ({
  settings: {
    ...DEFAULT_DISCORD_RPC_SETTINGS,
    enabled,
    showProjectName: true,
    clientId: "123456789012345678",
  },
  context: { ...SAMPLE_CONTEXT, projectName },
});

describe("DiscordRpcService", () => {
  it.live("clears the presence when the client that asked for it goes away", () =>
    Effect.gen(function* () {
      const discord = yield* fakeDiscord;
      const service = yield* DiscordRpcService.make(discord.options);
      const browser = yield* Scope.make();
      const client = yield* service.openClient.pipe(Scope.provide(browser));

      yield* client.sync(presence("Phone"));
      expect(yield* discord.next).toBe("Working on Phone");

      yield* Scope.close(browser, Exit.void);
      expect(yield* discord.next).toBeNull();
      expect((yield* service.getState()).connectionState).toBe("disabled");
      expect((yield* service.reconnect()).connectionState).toBe("disabled");
    }).pipe(Effect.scoped, Effect.provide(layerConfig("web"))),
  );

  it.live("falls back to a client that is still connected and has its presence on", () =>
    Effect.gen(function* () {
      const discord = yield* fakeDiscord;
      const service = yield* DiscordRpcService.make(discord.options);
      const first = yield* service.openClient;
      const second = yield* service.openClient;

      yield* first.sync(presence("First"));
      expect(yield* discord.next).toBe("Working on First");
      yield* second.sync(presence("Second"));
      expect(yield* discord.next).toBe("Working on Second");

      yield* second.sync(presence("Second", false));
      expect(yield* discord.next).toBe("Working on First");
      yield* first.sync(presence("First", false));
      expect(yield* discord.next).toBeNull();
    }).pipe(Effect.scoped, Effect.provide(layerConfig("web"))),
  );

  it.live("leaves Discord to the desktop app when that runs the server", () =>
    Effect.gen(function* () {
      const discord = yield* fakeDiscord;
      const service = yield* DiscordRpcService.make(discord.options);
      const client = yield* service.openClient;

      expect(yield* client.sync(presence("Phone"))).toEqual(DEFAULT_DISCORD_RPC_STATUS);
      expect(yield* service.reconnect()).toEqual(DEFAULT_DISCORD_RPC_STATUS);

      // A standalone server's presence arriving alone shows that the first one never connected.
      const standalone = yield* DiscordRpcService.make(discord.options).pipe(
        Effect.provide(layerConfig("web")),
      );
      yield* (yield* standalone.openClient).sync(presence("Standalone"));
      expect(yield* discord.next).toBe("Working on Standalone");
      expect(discord.connections()).toBe(1);
    }).pipe(Effect.scoped, Effect.provide(layerConfig("desktop"))),
  );

  it.effect(
    "starts disabled with server transport and reports disabled and missing_client_id on sync",
    () =>
      Effect.gen(function* () {
        const service = yield* DiscordRpcService.make({ socketCandidates: [], debounceMs: 0 });
        const client = yield* service.openClient;

        const initial = yield* service.getState();
        expect(initial).toEqual({
          ...DEFAULT_DISCORD_RPC_STATUS,
          connectionState: "disabled",
          transport: "server",
        });

        const disabled = yield* client.sync({
          settings: {
            ...DEFAULT_DISCORD_RPC_SETTINGS,
            enabled: false,
            clientId: "123456789012345678",
          },
          context: SAMPLE_CONTEXT,
        });
        expect(disabled.connectionState).toBe("disabled");
        expect(disabled.transport).toBe("server");

        const reconnectedWhileDisabled = yield* service.reconnect();
        expect(reconnectedWhileDisabled.connectionState).toBe("disabled");

        const missingClientId = yield* client.sync({
          settings: { ...DEFAULT_DISCORD_RPC_SETTINGS, enabled: true, clientId: "invalid" },
          context: SAMPLE_CONTEXT,
        });
        expect(missingClientId.connectionState).toBe("missing_client_id");
        expect(missingClientId.transport).toBe("server");
        expect(yield* service.getState()).toEqual(missingClientId);

        const reconnectedMissingId = yield* service.reconnect();
        expect(reconnectedMissingId.connectionState).toBe("missing_client_id");
      }).pipe(
        Effect.scoped,
        Effect.provide(layerConfig("web")),
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.Environment, {}),
      ),
  );

  it.live("disposes the IPC controller and clears activity when its scope closes", () =>
    Effect.gen(function* () {
      const socketPath = makeTempSocketPath();
      const setActivityReceived = yield* Deferred.make<void>();
      const clearActivityReceived = yield* Deferred.make<void>();
      const socketClosed = yield* Deferred.make<void>();
      let serverSocket: NodeNet.Socket | null = null;

      const server = yield* Effect.acquireRelease(
        Effect.promise(
          () =>
            new Promise<NodeNet.Server>((resolve, reject) => {
              const created = NodeNet.createServer((socket) => {
                serverSocket = socket;
                const parser = new DiscordIpcFrameParser();
                socket.on("data", (chunk: Buffer) => {
                  const frames: ReadonlyArray<DiscordIpcFrame> = parser.push(chunk);
                  for (const frame of frames) {
                    if (frame.op === DISCORD_IPC_OP_HANDSHAKE) {
                      socket.write(
                        encodeDiscordIpcFrame(DISCORD_IPC_OP_FRAME, {
                          cmd: "DISPATCH",
                          evt: "READY",
                          data: {
                            user: {
                              id: "111222333444555666",
                              username: "tester",
                              global_name: "Tester",
                            },
                          },
                        }),
                      );
                    } else if (frame.op === DISCORD_IPC_OP_FRAME) {
                      const payload = frame.payload as {
                        readonly cmd?: string;
                        readonly args?: { readonly activity?: unknown };
                      };
                      if (payload.cmd === "SET_ACTIVITY") {
                        if (payload.args?.activity === null) {
                          Deferred.doneUnsafe(clearActivityReceived, Exit.void);
                        } else {
                          Deferred.doneUnsafe(setActivityReceived, Exit.void);
                        }
                      }
                    }
                  }
                });
                socket.on("close", () => {
                  Deferred.doneUnsafe(socketClosed, Exit.void);
                });
              });
              created.once("error", reject);
              created.listen(socketPath, () => resolve(created));
            }),
        ),
        (created) =>
          Effect.promise(async () => {
            serverSocket?.destroy();
            await new Promise<void>((resolve) => created.close(() => resolve()));
            if (!IS_WINDOWS_HOST && NodeFS.existsSync(socketPath)) {
              NodeFS.unlinkSync(socketPath);
            }
          }),
      );
      expect(server.listening).toBe(true);

      const serviceScope = yield* Scope.make();
      const service = yield* DiscordRpcService.make({
        socketCandidates: [{ slot: 0, path: socketPath }],
        debounceMs: 0,
        reconnectBackoffMs: [50],
      }).pipe(Scope.provide(serviceScope));
      const client = yield* service.openClient;

      yield* client.sync({
        settings: {
          ...DEFAULT_DISCORD_RPC_SETTINGS,
          enabled: true,
          clientId: "123456789012345678",
        },
        context: SAMPLE_CONTEXT,
      });

      yield* Deferred.await(setActivityReceived);
      const connected = yield* service.getState();
      expect(connected.connectionState).toBe("connected");
      expect(connected.transport).toBe("server");
      expect(connected.discordUsername).toBe("Tester");

      yield* Scope.close(serviceScope, Exit.void);

      yield* Deferred.await(clearActivityReceived);
      yield* Deferred.await(socketClosed);

      // Disposed controller ignores further sync calls.
      const afterDispose = yield* client.sync({
        settings: { ...DEFAULT_DISCORD_RPC_SETTINGS, enabled: true, clientId: "" },
        context: SAMPLE_CONTEXT,
      });
      expect(afterDispose.connectionState).toBe("connected");
    }).pipe(Effect.scoped, Effect.provide(layerConfig("web"))),
  );

  it.effect("provides a scoped production layer and no-op test layer", () =>
    Effect.gen(function* () {
      const testStatus = yield* Effect.gen(function* () {
        const service = yield* DiscordRpcService.DiscordRpcService;
        return yield* service.getState();
      }).pipe(Effect.provide(DiscordRpcService.layerTest));
      expect(testStatus).toEqual(DEFAULT_DISCORD_RPC_STATUS);

      const prodStatus = yield* Effect.gen(function* () {
        const service = yield* DiscordRpcService.DiscordRpcService;
        return yield* service.getState();
      }).pipe(
        Effect.provide(
          DiscordRpcService.layer.pipe(
            Layer.provide(layerConfig("web")),
            Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
            Layer.provide(Layer.succeed(HostProcess.Environment, {})),
          ),
        ),
      );
      expect(prodStatus).toEqual({
        ...DEFAULT_DISCORD_RPC_STATUS,
        connectionState: "disabled",
        transport: "server",
      });
    }),
  );
});
