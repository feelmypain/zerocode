// @effect-diagnostics nodeBuiltinImport:off -- Pure path construction for Discord local IPC Unix sockets.
import * as NodePath from "node:path";

import type { DiscordRpcResolvedActivity } from "@zerocode/contracts/discord-rpc";

export const DISCORD_IPC_OP_HANDSHAKE = 0;
export const DISCORD_IPC_OP_FRAME = 1;
export const DISCORD_IPC_OP_CLOSE = 2;
export const DISCORD_IPC_OP_PING = 3;
export const DISCORD_IPC_OP_PONG = 4;

const MAX_IPC_FRAME_BYTES = 1024 * 1024;
const MAX_IPC_SLOTS = 10;

export interface DiscordIpcSocketCandidate {
  readonly slot: number;
  readonly path: string;
}

export function getDiscordIpcSocketCandidates(
  platform: NodeJS.Platform,
  env: Readonly<Record<string, string | undefined>>,
): ReadonlyArray<DiscordIpcSocketCandidate> {
  if (platform === "win32") {
    return Array.from({ length: MAX_IPC_SLOTS }, (_, slot) => ({
      slot,
      path: `\\\\?\\pipe\\discord-ipc-${slot}`,
    }));
  }

  const baseDirs = new Set<string>();
  for (const dir of [env.XDG_RUNTIME_DIR, env.TMPDIR, env.TMP, env.TEMP, "/tmp"]) {
    const trimmed = dir?.trim();
    if (trimmed) {
      baseDirs.add(trimmed);
    }
  }

  const prefixes: string[] = [];
  for (const dir of baseDirs) {
    prefixes.push(dir);
    if (platform === "linux") {
      prefixes.push(NodePath.posix.join(dir, "app", "com.discordapp.Discord"));
      prefixes.push(NodePath.posix.join(dir, "snap.discord"));
    }
  }

  const candidates: DiscordIpcSocketCandidate[] = [];
  for (let slot = 0; slot < MAX_IPC_SLOTS; slot += 1) {
    for (const prefix of prefixes) {
      candidates.push({
        slot,
        path: NodePath.posix.join(prefix, `discord-ipc-${slot}`),
      });
    }
  }
  return candidates;
}

export function prioritizeDiscordIpcCandidates(
  candidates: ReadonlyArray<DiscordIpcSocketCandidate>,
  preferredPath: string | null,
): ReadonlyArray<DiscordIpcSocketCandidate> {
  if (!preferredPath || candidates.length <= 1) return candidates;
  const preferredIndex = candidates.findIndex((candidate) => candidate.path === preferredPath);
  if (preferredIndex <= 0) return candidates;
  const preferred = candidates[preferredIndex]!;
  return [
    preferred,
    ...candidates.slice(0, preferredIndex),
    ...candidates.slice(preferredIndex + 1),
  ];
}

export function encodeDiscordIpcFrame(op: number, payload: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  const packet = Buffer.allocUnsafe(8 + body.length);
  packet.writeUInt32LE(op, 0);
  packet.writeUInt32LE(body.length, 4);
  body.copy(packet, 8);
  return packet;
}

export interface DiscordIpcFrame {
  readonly op: number;
  readonly payload: unknown;
}

export class DiscordIpcFrameParser {
  private buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);

  push(chunk: Buffer): ReadonlyArray<DiscordIpcFrame> {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    const frames: DiscordIpcFrame[] = [];

    while (this.buffer.length >= 8) {
      const op = this.buffer.readUInt32LE(0);
      const length = this.buffer.readUInt32LE(4);
      if (length > MAX_IPC_FRAME_BYTES) {
        this.buffer = Buffer.alloc(0);
        throw new Error(`Discord IPC frame exceeds ${MAX_IPC_FRAME_BYTES} bytes.`);
      }
      if (this.buffer.length < 8 + length) {
        break;
      }
      const rawJson = this.buffer.subarray(8, 8 + length).toString("utf8");
      this.buffer = this.buffer.subarray(8 + length);
      let payload: unknown = null;
      if (rawJson.length > 0) {
        try {
          payload = JSON.parse(rawJson);
        } catch {
          payload = rawJson;
        }
      }
      frames.push({ op, payload });
    }
    return frames;
  }

  reset(): void {
    this.buffer = Buffer.alloc(0);
  }
}

export function toDiscordWireActivity(
  activity: DiscordRpcResolvedActivity,
): Record<string, unknown> {
  const wire: Record<string, unknown> = {
    type: activity.type,
  };
  if (activity.details !== undefined) wire.details = activity.details;
  if (activity.state !== undefined) wire.state = activity.state;
  if (activity.startTimestampSec !== undefined) {
    wire.timestamps = { start: activity.startTimestampSec };
  }
  const assets: Record<string, string> = {};
  if (activity.largeImageKey !== undefined) assets.large_image = activity.largeImageKey;
  if (activity.largeImageText !== undefined) assets.large_text = activity.largeImageText;
  if (activity.smallImageKey !== undefined) assets.small_image = activity.smallImageKey;
  if (activity.smallImageText !== undefined) assets.small_text = activity.smallImageText;
  if (Object.keys(assets).length > 0) {
    wire.assets = assets;
  }
  if (activity.buttons && activity.buttons.length > 0) {
    wire.buttons = activity.buttons.map((button) => ({
      label: button.label,
      url: button.url,
    }));
  }
  return wire;
}

export interface ReadyUserInfo {
  readonly username: string | null;
  readonly userId: string | null;
}

export function parseReadyUser(payload: unknown): ReadyUserInfo | null {
  if (typeof payload !== "object" || payload === null) return null;
  const record = payload as {
    readonly cmd?: unknown;
    readonly evt?: unknown;
    readonly data?: unknown;
  };
  if (record.cmd !== "DISPATCH" || record.evt !== "READY") return null;
  const data = record.data as {
    readonly user?: {
      readonly id?: unknown;
      readonly username?: unknown;
      readonly global_name?: unknown;
    };
  };
  const user = data?.user;
  const globalName = typeof user?.global_name === "string" ? user.global_name.trim() : "";
  const username = typeof user?.username === "string" ? user.username.trim() : "";
  const userId = typeof user?.id === "string" ? user.id.trim() : "";
  return {
    username: globalName || username || null,
    userId: userId || null,
  };
}

export function parseCloseReason(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null) return null;
  const message = (payload as { readonly message?: unknown }).message;
  return typeof message === "string" && message.trim().length > 0 ? message.trim() : null;
}
