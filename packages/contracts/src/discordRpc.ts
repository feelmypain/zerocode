import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/**
 * Optional built-in Discord Application ID. Leave empty until an official ZeroCode
 * Discord application is registered; users can always configure or override one in Settings.
 */
const DEFAULT_DISCORD_RPC_CLIENT_ID = "";

export const DISCORD_RPC_ACTIVITY_TYPES = [
  "playing",
  "listening",
  "watching",
  "competing",
] as const;
export const DiscordRpcActivityType = Schema.Literals(DISCORD_RPC_ACTIVITY_TYPES);
export type DiscordRpcActivityType = typeof DiscordRpcActivityType.Type;

export const DISCORD_RPC_PRIVACY_PRESETS = ["full", "balanced", "stealth", "custom"] as const;
export const DiscordRpcPrivacyPreset = Schema.Literals(DISCORD_RPC_PRIVACY_PRESETS);
export type DiscordRpcPrivacyPreset = typeof DiscordRpcPrivacyPreset.Type;

export const DISCORD_RPC_TEXT_MODES = ["auto", "custom"] as const;
export const DiscordRpcTextMode = Schema.Literals(DISCORD_RPC_TEXT_MODES);
export type DiscordRpcTextMode = typeof DiscordRpcTextMode.Type;

export const DISCORD_RPC_TIMESTAMP_MODES = ["session", "thread", "turn", "off"] as const;
export const DiscordRpcTimestampMode = Schema.Literals(DISCORD_RPC_TIMESTAMP_MODES);
export type DiscordRpcTimestampMode = typeof DiscordRpcTimestampMode.Type;

const DISCORD_RPC_AGENT_STATUSES = ["working", "waiting", "idle", "browsing"] as const;
export const DiscordRpcAgentStatus = Schema.Literals(DISCORD_RPC_AGENT_STATUSES);
export type DiscordRpcAgentStatus = typeof DiscordRpcAgentStatus.Type;

const DISCORD_RPC_CONNECTION_STATES = [
  "disabled",
  "missing_client_id",
  "connecting",
  "connected",
  "discord_not_found",
  "error",
] as const;
export const DiscordRpcConnectionState = Schema.Literals(DISCORD_RPC_CONNECTION_STATES);
export type DiscordRpcConnectionState = typeof DiscordRpcConnectionState.Type;

const DISCORD_RPC_TRANSPORTS = ["desktop", "server", "none"] as const;
export const DiscordRpcTransport = Schema.Literals(DISCORD_RPC_TRANSPORTS);
export type DiscordRpcTransport = typeof DiscordRpcTransport.Type;

const MIN_DISCORD_RPC_IDLE_MINUTES = 0;
const MAX_DISCORD_RPC_IDLE_MINUTES = 120;
export const MAX_DISCORD_RPC_HIDDEN_PROJECTS = 64;
export const MAX_DISCORD_RPC_TEXT_LENGTH = 128;
export const MAX_DISCORD_RPC_BUTTON_LABEL_LENGTH = 32;
export const MAX_DISCORD_RPC_URL_LENGTH = 512;

export const DiscordRpcIdleTimeoutMinutes = Schema.Int.check(
  Schema.isBetween({
    minimum: MIN_DISCORD_RPC_IDLE_MINUTES,
    maximum: MAX_DISCORD_RPC_IDLE_MINUTES,
  }),
);
export type DiscordRpcIdleTimeoutMinutes = typeof DiscordRpcIdleTimeoutMinutes.Type;

export const DiscordRpcSettings = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  clientId: Schema.String.check(Schema.isMaxLength(32)).pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_DISCORD_RPC_CLIENT_ID)),
  ),
  activityType: DiscordRpcActivityType.pipe(
    Schema.withDecodingDefault(Effect.succeed("playing" as const)),
  ),
  privacyPreset: DiscordRpcPrivacyPreset.pipe(
    Schema.withDecodingDefault(Effect.succeed("balanced" as const)),
  ),
  showProjectName: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  showThreadTitle: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  showGitBranch: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  showProviderName: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  showModelName: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  showAgentStatus: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  showSuperProjectCount: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  hideInPrivateProjects: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  hiddenProjectNames: Schema.Array(Schema.String.check(Schema.isMaxLength(128)))
    .check(Schema.isMaxLength(MAX_DISCORD_RPC_HIDDEN_PROJECTS))
    .pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  hiddenProjectPlaceholder: Schema.String.check(Schema.isMaxLength(64)).pipe(
    Schema.withDecodingDefault(Effect.succeed("Private project")),
  ),
  hideWhenIdle: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  hideInEphemeralThreads: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  detailsMode: DiscordRpcTextMode.pipe(Schema.withDecodingDefault(Effect.succeed("auto" as const))),
  customDetailsTemplate: Schema.String.check(Schema.isMaxLength(MAX_DISCORD_RPC_TEXT_LENGTH)).pipe(
    Schema.withDecodingDefault(Effect.succeed("Working on {project}")),
  ),
  stateMode: DiscordRpcTextMode.pipe(Schema.withDecodingDefault(Effect.succeed("auto" as const))),
  customStateTemplate: Schema.String.check(Schema.isMaxLength(MAX_DISCORD_RPC_TEXT_LENGTH)).pipe(
    Schema.withDecodingDefault(Effect.succeed("{status} · {provider} ({model})")),
  ),
  idleText: Schema.String.check(Schema.isMaxLength(MAX_DISCORD_RPC_TEXT_LENGTH)).pipe(
    Schema.withDecodingDefault(Effect.succeed("Idle in ZeroCode")),
  ),
  timestampMode: DiscordRpcTimestampMode.pipe(
    Schema.withDecodingDefault(Effect.succeed("session" as const)),
  ),
  idleTimeoutMinutes: DiscordRpcIdleTimeoutMinutes.pipe(
    Schema.withDecodingDefault(Effect.succeed(10)),
  ),
  largeImageKey: Schema.String.check(Schema.isMaxLength(MAX_DISCORD_RPC_URL_LENGTH)).pipe(
    Schema.withDecodingDefault(Effect.succeed("")),
  ),
  largeImageText: Schema.String.check(Schema.isMaxLength(MAX_DISCORD_RPC_TEXT_LENGTH)).pipe(
    Schema.withDecodingDefault(Effect.succeed("ZeroCode")),
  ),
  showSmallImage: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  smallImageKey: Schema.String.check(Schema.isMaxLength(MAX_DISCORD_RPC_URL_LENGTH)).pipe(
    Schema.withDecodingDefault(Effect.succeed("")),
  ),
  smallImageText: Schema.String.check(Schema.isMaxLength(MAX_DISCORD_RPC_TEXT_LENGTH)).pipe(
    Schema.withDecodingDefault(Effect.succeed("")),
  ),
  showButtons: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  button1Label: Schema.String.check(Schema.isMaxLength(MAX_DISCORD_RPC_BUTTON_LABEL_LENGTH)).pipe(
    Schema.withDecodingDefault(Effect.succeed("Get ZeroCode")),
  ),
  button1Url: Schema.String.check(Schema.isMaxLength(MAX_DISCORD_RPC_URL_LENGTH)).pipe(
    Schema.withDecodingDefault(Effect.succeed("https://github.com/feelmypain/zerocode")),
  ),
  button2Label: Schema.String.check(Schema.isMaxLength(MAX_DISCORD_RPC_BUTTON_LABEL_LENGTH)).pipe(
    Schema.withDecodingDefault(Effect.succeed("")),
  ),
  button2Url: Schema.String.check(Schema.isMaxLength(MAX_DISCORD_RPC_URL_LENGTH)).pipe(
    Schema.withDecodingDefault(Effect.succeed("")),
  ),
});
export type DiscordRpcSettings = typeof DiscordRpcSettings.Type;

export const DEFAULT_DISCORD_RPC_SETTINGS: DiscordRpcSettings = Schema.decodeSync(
  DiscordRpcSettings,
)({});

export const DiscordRpcPresenceContext = Schema.Struct({
  projectName: Schema.NullOr(Schema.String.check(Schema.isMaxLength(256))),
  threadTitle: Schema.NullOr(Schema.String.check(Schema.isMaxLength(256))),
  branch: Schema.NullOr(Schema.String.check(Schema.isMaxLength(256))),
  providerName: Schema.NullOr(Schema.String.check(Schema.isMaxLength(128))),
  modelName: Schema.NullOr(Schema.String.check(Schema.isMaxLength(128))),
  agentStatus: DiscordRpcAgentStatus,
  isSuperProject: Schema.Boolean,
  superProjectCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  isEphemeralThread: Schema.Boolean,
  isWindowFocused: Schema.Boolean,
  isUserIdle: Schema.Boolean,
  sessionStartedAtMs: Schema.Number.check(Schema.isFinite(), Schema.isGreaterThanOrEqualTo(0)),
  threadStartedAtMs: Schema.NullOr(
    Schema.Number.check(Schema.isFinite(), Schema.isGreaterThanOrEqualTo(0)),
  ),
  turnStartedAtMs: Schema.NullOr(
    Schema.Number.check(Schema.isFinite(), Schema.isGreaterThanOrEqualTo(0)),
  ),
});
export type DiscordRpcPresenceContext = typeof DiscordRpcPresenceContext.Type;

export const DiscordRpcResolvedButton = Schema.Struct({
  label: Schema.String.check(Schema.isMaxLength(MAX_DISCORD_RPC_BUTTON_LABEL_LENGTH)),
  url: Schema.String.check(Schema.isMaxLength(MAX_DISCORD_RPC_URL_LENGTH)),
});
export type DiscordRpcResolvedButton = typeof DiscordRpcResolvedButton.Type;

export const DiscordRpcResolvedActivity = Schema.Struct({
  type: Schema.Literals([0, 2, 3, 5]),
  details: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(MAX_DISCORD_RPC_TEXT_LENGTH))),
  state: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(MAX_DISCORD_RPC_TEXT_LENGTH))),
  startTimestampSec: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  largeImageKey: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(MAX_DISCORD_RPC_URL_LENGTH)),
  ),
  largeImageText: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(MAX_DISCORD_RPC_TEXT_LENGTH)),
  ),
  smallImageKey: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(MAX_DISCORD_RPC_URL_LENGTH)),
  ),
  smallImageText: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(MAX_DISCORD_RPC_TEXT_LENGTH)),
  ),
  buttons: Schema.optionalKey(Schema.Array(DiscordRpcResolvedButton).check(Schema.isMaxLength(2))),
});
export type DiscordRpcResolvedActivity = typeof DiscordRpcResolvedActivity.Type;

export const DiscordRpcStatus = Schema.Struct({
  connectionState: DiscordRpcConnectionState,
  transport: DiscordRpcTransport,
  discordUsername: Schema.NullOr(Schema.String),
  discordUserId: Schema.NullOr(Schema.String),
  ipcSlot: Schema.NullOr(Schema.Int),
  lastError: Schema.NullOr(Schema.String),
  lastUpdatedAt: Schema.NullOr(Schema.String),
  activeActivity: Schema.NullOr(DiscordRpcResolvedActivity),
});
export type DiscordRpcStatus = typeof DiscordRpcStatus.Type;

export const DEFAULT_DISCORD_RPC_STATUS: DiscordRpcStatus = {
  connectionState: "disabled",
  transport: "none",
  discordUsername: null,
  discordUserId: null,
  ipcSlot: null,
  lastError: null,
  lastUpdatedAt: null,
  activeActivity: null,
};

export const DiscordRpcSyncInput = Schema.Struct({
  settings: DiscordRpcSettings,
  context: DiscordRpcPresenceContext,
});
export type DiscordRpcSyncInput = typeof DiscordRpcSyncInput.Type;

const DISCORD_RPC_CLIENT_ID_PATTERN = /^\d{17,20}$/;

export function isValidDiscordRpcClientId(clientId: string): boolean {
  const trimmed = clientId.trim();
  return trimmed.length === 0 || DISCORD_RPC_CLIENT_ID_PATTERN.test(trimmed);
}

export function resolveEffectiveDiscordRpcClientId(clientId: string): string {
  const trimmed = clientId.trim();
  if (DISCORD_RPC_CLIENT_ID_PATTERN.test(trimmed)) return trimmed;
  return DISCORD_RPC_CLIENT_ID_PATTERN.test(DEFAULT_DISCORD_RPC_CLIENT_ID)
    ? DEFAULT_DISCORD_RPC_CLIENT_ID
    : "";
}
