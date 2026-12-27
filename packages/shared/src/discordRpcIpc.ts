// @effect-diagnostics nodeBuiltinImport:off -- Discord's local IPC transport uses Node's net sockets directly without external dependencies.
// @effect-diagnostics globalTimers:off -- Low-level net.Socket debounce, connect/handshake timeouts, and reconnect backoff live inside the imperative IPC transport.
import * as NodeCrypto from "node:crypto";
import * as NodeNet from "node:net";

import * as DateTime from "effect/DateTime";

import {
  DEFAULT_DISCORD_RPC_STATUS,
  resolveEffectiveDiscordRpcClientId,
  type DiscordRpcPresenceContext,
  type DiscordRpcResolvedActivity,
  type DiscordRpcSettings,
  type DiscordRpcStatus,
  type DiscordRpcTransport,
} from "@zerocode/contracts/discord-rpc";

import {
  areDiscordRpcActivitiesEqual,
  areDiscordRpcStatusesEqual,
  buildDiscordRpcActivity,
  type DiscordRpcActivityEnricher,
} from "./discordRpc.ts";
import {
  DISCORD_IPC_OP_CLOSE,
  DISCORD_IPC_OP_FRAME,
  DISCORD_IPC_OP_HANDSHAKE,
  DISCORD_IPC_OP_PING,
  DISCORD_IPC_OP_PONG,
  DiscordIpcFrameParser,
  encodeDiscordIpcFrame,
  getDiscordIpcSocketCandidates,
  parseCloseReason,
  parseReadyUser,
  prioritizeDiscordIpcCandidates,
  toDiscordWireActivity,
  type DiscordIpcFrame,
  type DiscordIpcSocketCandidate,
  type ReadyUserInfo,
} from "./discordRpcWire.ts";

export {
  DISCORD_IPC_OP_FRAME,
  DISCORD_IPC_OP_HANDSHAKE,
  DISCORD_IPC_OP_PING,
  DISCORD_IPC_OP_PONG,
  DiscordIpcFrameParser,
  encodeDiscordIpcFrame,
  getDiscordIpcSocketCandidates,
  prioritizeDiscordIpcCandidates,
  type DiscordIpcFrame,
  type DiscordIpcSocketCandidate,
};

const DEFAULT_CONNECT_TIMEOUT_MS = 1_500;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 4_000;
const ACTIVITY_DEBOUNCE_MS = 1_500;
const RECONNECT_BACKOFF_MS = [5_000, 10_000, 20_000, 30_000] as const;

export interface DiscordRpcControllerOptions {
  readonly transport: DiscordRpcTransport;
  readonly pid?: number;
  readonly platform?: NodeJS.Platform;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly socketCandidates?: ReadonlyArray<DiscordIpcSocketCandidate>;
  readonly debounceMs?: number;
  readonly connectTimeoutMs?: number;
  readonly handshakeTimeoutMs?: number;
  readonly reconnectBackoffMs?: ReadonlyArray<number>;
  readonly enrichers?: ReadonlyArray<DiscordRpcActivityEnricher>;
  readonly connectSocket?: (socketPath: string) => NodeNet.Socket;
  readonly nowIso?: () => string;
}

export type DiscordRpcControllerOverrides = Omit<
  DiscordRpcControllerOptions,
  "transport" | "pid" | "platform" | "env"
>;

type StatusListener = (status: DiscordRpcStatus) => void;

type CandidateAttemptResult =
  | {
      readonly kind: "connected";
      readonly socket: NodeNet.Socket;
      readonly parser: DiscordIpcFrameParser;
      readonly user: ReadyUserInfo;
    }
  | { readonly kind: "unavailable" }
  | { readonly kind: "handshake_error"; readonly message: string };

export class DiscordRpcController {
  private readonly transport: DiscordRpcTransport;
  private readonly pid: number;
  private readonly platform: NodeJS.Platform;
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly overrideCandidates: ReadonlyArray<DiscordIpcSocketCandidate> | undefined;
  private readonly debounceMs: number;
  private readonly connectTimeoutMs: number;
  private readonly handshakeTimeoutMs: number;
  private readonly reconnectBackoffMs: ReadonlyArray<number>;
  private readonly enrichers: ReadonlyArray<DiscordRpcActivityEnricher> | undefined;
  private readonly connectSocket: (socketPath: string) => NodeNet.Socket;
  private readonly nowIso: () => string;

  private socket: NodeNet.Socket | null = null;
  private parser = new DiscordIpcFrameParser();
  private connectedClientId: string | null = null;
  private lastConnectedPath: string | null = null;
  private connectGeneration = 0;
  private connecting = false;
  private disposed = false;

  private latestSettings: DiscordRpcSettings | null = null;
  private latestContext: DiscordRpcPresenceContext | null = null;
  private pendingActivity: DiscordRpcResolvedActivity | null = null;
  private hasSentActivity = false;
  private lastSentActivity: DiscordRpcResolvedActivity | null = null;

  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;

  private readonly listeners = new Set<StatusListener>();
  private status: DiscordRpcStatus;

  constructor(options: DiscordRpcControllerOptions) {
    this.transport = options.transport;
    this.pid = options.pid ?? 0;
    this.platform = options.platform ?? "linux";
    this.env = options.env ?? {};
    this.overrideCandidates = options.socketCandidates;
    this.debounceMs = options.debounceMs ?? ACTIVITY_DEBOUNCE_MS;
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    this.reconnectBackoffMs = options.reconnectBackoffMs ?? RECONNECT_BACKOFF_MS;
    this.enrichers = options.enrichers;
    this.connectSocket =
      options.connectSocket ?? ((socketPath) => NodeNet.createConnection(socketPath));
    this.nowIso = options.nowIso ?? (() => DateTime.formatIso(DateTime.nowUnsafe()));
    this.status = {
      ...DEFAULT_DISCORD_RPC_STATUS,
      transport: this.transport,
    };
  }

  getStatus(): DiscordRpcStatus {
    return this.status;
  }

  subscribe(listener: StatusListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private setStatus(next: DiscordRpcStatus): void {
    if (areDiscordRpcStatusesEqual(this.status, next)) return;
    this.status = next;
    for (const listener of this.listeners) {
      listener(next);
    }
  }

  private resolvePendingActivity(
    settings: DiscordRpcSettings,
    context: DiscordRpcPresenceContext,
  ): DiscordRpcResolvedActivity | null {
    const built = buildDiscordRpcActivity(
      settings,
      context,
      this.enrichers ? { enrichers: this.enrichers } : undefined,
    );
    return built.visible ? built.activity : null;
  }

  sync(settings: DiscordRpcSettings, context: DiscordRpcPresenceContext): DiscordRpcStatus {
    if (!settings.enabled) return this.disable();
    if (this.disposed) return this.status;
    this.latestSettings = settings;
    this.latestContext = context;

    const effectiveClientId = resolveEffectiveDiscordRpcClientId(settings.clientId);
    if (!effectiveClientId) {
      this.clearTimers();
      this.pendingActivity = null;
      this.closeSocket();
      this.setStatus({
        ...DEFAULT_DISCORD_RPC_STATUS,
        connectionState: "missing_client_id",
        transport: this.transport,
      });
      return this.status;
    }

    this.pendingActivity = this.resolvePendingActivity(settings, context);

    if (this.connectedClientId !== null && this.connectedClientId !== effectiveClientId) {
      this.closeSocket();
    }

    if (this.socket && !this.socket.destroyed && this.status.connectionState === "connected") {
      this.scheduleActivityFlush(this.pendingActivity === null);
    } else if (!this.connecting) {
      void this.connect(effectiveClientId);
    }

    return this.status;
  }

  /** Clears the presence and disconnects until the next enabled `sync`. */
  disable(): DiscordRpcStatus {
    if (this.disposed) return this.status;
    this.latestSettings = null;
    this.latestContext = null;
    this.clearTimers();
    this.pendingActivity = null;
    const flushed = this.sendClearActivity();
    this.closeSocket(flushed);
    this.setStatus({
      ...DEFAULT_DISCORD_RPC_STATUS,
      connectionState: "disabled",
      transport: this.transport,
    });
    return this.status;
  }

  async reconnect(): Promise<DiscordRpcStatus> {
    if (this.disposed) return this.status;
    this.clearTimers();
    this.reconnectAttempt = 0;
    this.closeSocket();

    const settings = this.latestSettings;
    if (!settings || !settings.enabled) {
      this.setStatus({
        ...DEFAULT_DISCORD_RPC_STATUS,
        connectionState: "disabled",
        transport: this.transport,
      });
      return this.status;
    }

    const effectiveClientId = resolveEffectiveDiscordRpcClientId(settings.clientId);
    if (!effectiveClientId) {
      this.setStatus({
        ...DEFAULT_DISCORD_RPC_STATUS,
        connectionState: "missing_client_id",
        transport: this.transport,
      });
      return this.status;
    }

    if (this.latestContext) {
      this.pendingActivity = this.resolvePendingActivity(settings, this.latestContext);
    }

    await this.connect(effectiveClientId);
    return this.status;
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimers();
    const flushed = this.sendClearActivity();
    this.closeSocket(flushed);
    this.listeners.clear();
  }

  private clearTimers(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private closeSocket(graceful = false): void {
    this.connectGeneration += 1;
    this.connecting = false;
    this.connectedClientId = null;
    this.hasSentActivity = false;
    this.lastSentActivity = null;
    this.parser.reset();
    if (this.socket) {
      const current = this.socket;
      this.socket = null;
      current.removeAllListeners();
      // Keep a silent error listener so a half-closed pipe never emits unhandled 'error'.
      current.on("error", () => {});
      if (graceful && !current.destroyed) {
        current.unref();
        current.end();
      } else {
        current.destroy();
      }
    }
  }

  private scheduleActivityFlush(immediate = false): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (immediate || this.debounceMs <= 0) {
      this.flushActivity();
      return;
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.flushActivity();
    }, this.debounceMs);
  }

  private flushActivity(): void {
    if (!this.socket || this.socket.destroyed || this.status.connectionState !== "connected") {
      return;
    }
    const nextActivity = this.pendingActivity;
    if (this.hasSentActivity && areDiscordRpcActivitiesEqual(this.lastSentActivity, nextActivity)) {
      return;
    }
    this.hasSentActivity = true;
    this.lastSentActivity = nextActivity;
    const args: Record<string, unknown> = {
      pid: this.pid,
      activity: nextActivity ? toDiscordWireActivity(nextActivity) : null,
    };
    this.writeFrame(DISCORD_IPC_OP_FRAME, {
      cmd: "SET_ACTIVITY",
      args,
      nonce: NodeCrypto.randomUUID(),
    });
    this.setStatus({
      ...this.status,
      lastUpdatedAt: this.nowIso(),
      activeActivity: nextActivity,
    });
  }

  private sendClearActivity(): boolean {
    if (!this.socket || this.socket.destroyed || this.status.connectionState !== "connected") {
      return false;
    }
    this.hasSentActivity = true;
    this.lastSentActivity = null;
    this.writeFrame(DISCORD_IPC_OP_FRAME, {
      cmd: "SET_ACTIVITY",
      args: { pid: this.pid, activity: null },
      nonce: NodeCrypto.randomUUID(),
    });
    return true;
  }

  private writeFrame(op: number, payload: unknown): void {
    if (!this.socket || this.socket.destroyed) return;
    try {
      this.socket.write(encodeDiscordIpcFrame(op, payload));
    } catch {
      // Close handler will manage reconnect state if the pipe broke.
    }
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.reconnectTimer !== null) return;
    const settings = this.latestSettings;
    if (!settings?.enabled) return;
    const effectiveClientId = resolveEffectiveDiscordRpcClientId(settings.clientId);
    if (!effectiveClientId) return;

    const index = Math.min(this.reconnectAttempt, this.reconnectBackoffMs.length - 1);
    const delayMs = this.reconnectBackoffMs[index] ?? 10_000;
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.disposed && this.latestSettings?.enabled) {
        const nextClientId = resolveEffectiveDiscordRpcClientId(this.latestSettings.clientId);
        if (nextClientId) {
          void this.connect(nextClientId);
        }
      }
    }, delayMs);
  }

  private async connect(clientId: string): Promise<void> {
    if (this.disposed || this.connecting) return;
    this.connecting = true;
    const generation = ++this.connectGeneration;

    this.setStatus({
      ...this.status,
      connectionState: "connecting",
      transport: this.transport,
      lastError: null,
    });

    const baseCandidates =
      this.overrideCandidates ?? getDiscordIpcSocketCandidates(this.platform, this.env);
    const candidates = prioritizeDiscordIpcCandidates(baseCandidates, this.lastConnectedPath);

    let lastHandshakeError: string | null = null;
    for (const candidate of candidates) {
      if (this.disposed || generation !== this.connectGeneration) {
        this.connecting = false;
        return;
      }

      const attempt = await this.tryConnectCandidate(candidate, clientId, generation);
      if (attempt.kind === "connected") {
        if (this.disposed || generation !== this.connectGeneration) {
          attempt.socket.destroy();
          this.connecting = false;
          return;
        }
        this.lastConnectedPath = candidate.path;
        this.attachConnectedSocket(
          attempt.socket,
          attempt.parser,
          clientId,
          candidate.slot,
          attempt.user,
        );
        this.connecting = false;
        return;
      }
      if (attempt.kind === "handshake_error") {
        lastHandshakeError = attempt.message;
        break;
      }
    }

    this.connecting = false;
    if (this.disposed || generation !== this.connectGeneration) return;

    if (lastHandshakeError) {
      this.setStatus({
        ...DEFAULT_DISCORD_RPC_STATUS,
        connectionState: "error",
        transport: this.transport,
        lastError: lastHandshakeError,
      });
    } else {
      this.setStatus({
        ...DEFAULT_DISCORD_RPC_STATUS,
        connectionState: "discord_not_found",
        transport: this.transport,
      });
    }
    this.scheduleReconnect();
  }

  private attachConnectedSocket(
    socket: NodeNet.Socket,
    parser: DiscordIpcFrameParser,
    clientId: string,
    slot: number,
    user: ReadyUserInfo,
  ): void {
    this.socket = socket;
    this.parser = parser;
    this.connectedClientId = clientId;
    this.reconnectAttempt = 0;
    this.hasSentActivity = false;
    this.lastSentActivity = null;

    socket.on("data", (chunk: Buffer) => {
      try {
        const frames = this.parser.push(chunk);
        for (const frame of frames) {
          if (frame.op === DISCORD_IPC_OP_PING) {
            this.writeFrame(DISCORD_IPC_OP_PONG, frame.payload);
          } else if (frame.op === DISCORD_IPC_OP_CLOSE) {
            const reason = parseCloseReason(frame.payload);
            this.handleDisconnect(reason);
            return;
          }
        }
      } catch (error) {
        this.handleDisconnect(error instanceof Error ? error.message : "Invalid Discord IPC frame");
      }
    });

    socket.on("error", () => {
      // Followed by close event.
    });

    socket.on("close", () => {
      if (this.socket === socket) {
        this.handleDisconnect(null);
      }
    });

    this.setStatus({
      connectionState: "connected",
      transport: this.transport,
      discordUsername: user.username,
      discordUserId: user.userId,
      ipcSlot: slot,
      lastError: null,
      lastUpdatedAt: this.nowIso(),
      activeActivity: null,
    });

    this.flushActivity();
  }

  private handleDisconnect(reason: string | null): void {
    this.closeSocket();
    if (this.disposed || !this.latestSettings?.enabled) return;
    this.setStatus({
      ...DEFAULT_DISCORD_RPC_STATUS,
      connectionState: reason ? "error" : "discord_not_found",
      transport: this.transport,
      lastError: reason,
    });
    this.scheduleReconnect();
  }

  private tryConnectCandidate(
    candidate: DiscordIpcSocketCandidate,
    clientId: string,
    generation: number,
  ): Promise<CandidateAttemptResult> {
    return new Promise((resolve) => {
      const socket = this.connectSocket(candidate.path);
      const parser = new DiscordIpcFrameParser();
      let settled = false;
      let connected = false;
      let timeout: ReturnType<typeof setTimeout> | null = null;

      const finish = (result: CandidateAttemptResult) => {
        if (settled) return;
        settled = true;
        if (timeout !== null) {
          clearTimeout(timeout);
          timeout = null;
        }
        socket.removeListener("connect", onConnect);
        socket.removeListener("data", onData);
        socket.removeListener("error", onError);
        socket.removeListener("close", onClose);
        if (result.kind !== "connected") {
          socket.destroy();
        }
        resolve(result);
      };

      const armTimeout = (delayMs: number, onExpire: () => CandidateAttemptResult) => {
        if (timeout !== null) clearTimeout(timeout);
        timeout = setTimeout(() => finish(onExpire()), delayMs);
      };

      armTimeout(this.connectTimeoutMs, () => ({ kind: "unavailable" }));

      const onConnect = () => {
        if (this.disposed || generation !== this.connectGeneration) {
          finish({ kind: "unavailable" });
          return;
        }
        connected = true;
        armTimeout(this.handshakeTimeoutMs, () => ({
          kind: "handshake_error",
          message: "Discord IPC handshake timed out.",
        }));
        socket.write(
          encodeDiscordIpcFrame(DISCORD_IPC_OP_HANDSHAKE, {
            v: 1,
            client_id: clientId,
          }),
        );
      };

      const onData = (chunk: Buffer) => {
        try {
          const frames = parser.push(chunk);
          for (const frame of frames) {
            if (frame.op === DISCORD_IPC_OP_PING) {
              socket.write(encodeDiscordIpcFrame(DISCORD_IPC_OP_PONG, frame.payload));
              continue;
            }
            if (frame.op === DISCORD_IPC_OP_CLOSE) {
              finish({
                kind: "handshake_error",
                message: parseCloseReason(frame.payload) ?? "Discord rejected the Application ID.",
              });
              return;
            }
            const user = parseReadyUser(frame.payload);
            if (user !== null) {
              finish({ kind: "connected", socket, parser, user });
              return;
            }
          }
        } catch (error) {
          finish({
            kind: "handshake_error",
            message: error instanceof Error ? error.message : "Invalid Discord IPC response.",
          });
        }
      };

      const onError = () => {
        finish({ kind: "unavailable" });
      };

      const onClose = () => {
        finish(
          connected
            ? {
                kind: "handshake_error",
                message:
                  "Discord closed the connection during handshake. Verify your Application ID.",
              }
            : { kind: "unavailable" },
        );
      };

      socket.on("connect", onConnect);
      socket.on("data", onData);
      socket.on("error", onError);
      socket.on("close", onClose);
    });
  }
}
