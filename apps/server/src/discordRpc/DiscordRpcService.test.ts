// @effect-diagnostics nodeBuiltinImport:off -- Mock Discord IPC server test binds a local net.Server pipe/socket directly.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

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
import * as Scope from "effect/Scope";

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

describe("DiscordRpcService", () => {
  it.effect(
    "starts disabled with server transport and reports disabled and missing_client_id on sync",
    () =>
      Effect.gen(function* () {
        const service = yield* DiscordRpcService.make({ socketCandidates: [], debounceMs: 0 });

        const initial = yield* service.getState();
        expect(initial).toEqual({
          ...DEFAULT_DISCORD_RPC_STATUS,
          connectionState: "disabled",
          transport: "server",
        });

        const disabled = yield* service.sync({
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

        const missingClientId = yield* service.sync({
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

      yield* service.sync({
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
      const afterDispose = yield* service.sync({
        settings: { ...DEFAULT_DISCORD_RPC_SETTINGS, enabled: true, clientId: "" },
        context: SAMPLE_CONTEXT,
      });
      expect(afterDispose.connectionState).toBe("connected");
    }).pipe(Effect.scoped),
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
