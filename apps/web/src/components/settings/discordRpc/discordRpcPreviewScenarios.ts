import type {
  DiscordRpcActivityType,
  DiscordRpcPresenceContext,
  DiscordRpcSettings,
} from "@zerocode/contracts/discord-rpc";
import {
  isProjectHiddenByDiscordPrivacy,
  type DiscordRpcAuditField,
} from "@zerocode/shared/discordRpc";
import { msg } from "gt-react";

export type PreviewScenario = "live" | "working" | "idle" | "private";

export const PREVIEW_SCENARIOS: ReadonlyArray<{
  readonly id: PreviewScenario;
  readonly label: string;
}> = [
  { id: "live", label: msg("Live") },
  { id: "working", label: msg("Working") },
  { id: "idle", label: msg("Idle") },
  { id: "private", label: msg("Private project") },
];

export const ACTIVITY_HEADER_LABELS: Readonly<Record<DiscordRpcActivityType, string>> = {
  playing: msg("Playing ZeroCode"),
  listening: msg("Listening to ZeroCode"),
  watching: msg("Watching ZeroCode"),
  competing: msg("Competing in ZeroCode"),
};

export const AUDIT_FIELD_LABELS: Readonly<Record<DiscordRpcAuditField, string>> = {
  project: msg("project name"),
  thread: msg("thread title"),
  branch: msg("git branch"),
  provider: msg("provider"),
  model: msg("model"),
  status: msg("agent status"),
  superProjectCount: msg("repo count"),
  timestamp: msg("elapsed time"),
};

const PREVIEW_REFERENCE_NOW_MS = 1_760_000_000_000;
const PREVIEW_SESSION_START_MS = PREVIEW_REFERENCE_NOW_MS - 252_000; // 04:12
const PREVIEW_THREAD_START_MS = PREVIEW_REFERENCE_NOW_MS - 135_000; // 02:15
const PREVIEW_TURN_START_MS = PREVIEW_REFERENCE_NOW_MS - 48_000; // 00:48

const SAMPLE_WORKING_THREAD_TITLE = msg("Implement Discord Rich Presence");
const SAMPLE_IDLE_THREAD_TITLE = msg("Refactor settings navigation");
const SAMPLE_PRIVATE_THREAD_TITLE = msg("Q4 acquisition roadmap");

function resolvePrivatePreviewProjectName(patterns: ReadonlyArray<string>): string {
  const defaultSample = "client-acme";
  if (patterns.length === 0 || isProjectHiddenByDiscordPrivacy(defaultSample, patterns)) {
    return defaultSample;
  }
  const firstNonEmpty = patterns.find((pattern) => pattern.trim().length > 0)?.trim();
  if (!firstNonEmpty) return defaultSample;
  return firstNonEmpty.replace(/\*+/g, "acme");
}

export function buildWorkingSampleContext(
  translate: (message: string) => string,
): DiscordRpcPresenceContext {
  return {
    projectName: "ZeroCode",
    threadTitle: translate(SAMPLE_WORKING_THREAD_TITLE),
    branch: "feat/discord-rpc",
    providerName: "Claude Code",
    modelName: "Claude Sonnet 4.5",
    agentStatus: "working",
    isSuperProject: true,
    superProjectCount: 3,
    isEphemeralThread: false,
    isWindowFocused: true,
    isUserIdle: false,
    sessionStartedAtMs: PREVIEW_SESSION_START_MS,
    threadStartedAtMs: PREVIEW_THREAD_START_MS,
    turnStartedAtMs: PREVIEW_TURN_START_MS,
  };
}

export function buildIdleSampleContext(
  translate: (message: string) => string,
): DiscordRpcPresenceContext {
  return {
    projectName: "ZeroCode",
    threadTitle: translate(SAMPLE_IDLE_THREAD_TITLE),
    branch: "main",
    providerName: "Claude Code",
    modelName: "Claude Sonnet 4.5",
    agentStatus: "idle",
    isSuperProject: false,
    superProjectCount: 0,
    isEphemeralThread: false,
    isWindowFocused: false,
    isUserIdle: true,
    sessionStartedAtMs: PREVIEW_SESSION_START_MS,
    threadStartedAtMs: PREVIEW_THREAD_START_MS,
    turnStartedAtMs: null,
  };
}

export function buildPrivateSampleContext(
  patterns: ReadonlyArray<string>,
  translate: (message: string) => string,
): DiscordRpcPresenceContext {
  return {
    projectName: resolvePrivatePreviewProjectName(patterns),
    threadTitle: translate(SAMPLE_PRIVATE_THREAD_TITLE),
    branch: "confidential/deal-room",
    providerName: "Codex",
    modelName: "GPT-5.4",
    agentStatus: "working",
    isSuperProject: true,
    superProjectCount: 2,
    isEphemeralThread: false,
    isWindowFocused: true,
    isUserIdle: false,
    sessionStartedAtMs: PREVIEW_SESSION_START_MS,
    threadStartedAtMs: PREVIEW_THREAD_START_MS,
    turnStartedAtMs: PREVIEW_TURN_START_MS,
  };
}

export function formatPreviewElapsed(
  timestampMode: DiscordRpcSettings["timestampMode"],
  startTimestampSec: number | undefined,
): string | null {
  if (startTimestampSec === undefined) return null;
  if (timestampMode === "turn") return "00:48";
  if (timestampMode === "thread") return "02:15";
  return "04:12";
}
