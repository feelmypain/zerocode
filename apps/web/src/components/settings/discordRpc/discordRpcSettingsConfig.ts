import {
  MAX_DISCORD_RPC_HIDDEN_PROJECTS,
  MAX_DISCORD_RPC_TEXT_LENGTH,
  type DiscordRpcActivityType,
  type DiscordRpcPrivacyPreset,
  type DiscordRpcSettings,
  type DiscordRpcTextMode,
  type DiscordRpcTimestampMode,
} from "@zerocode/contracts/discord-rpc";
import {
  withDiscordRpcPrivacyFlag,
  type DiscordRpcPrivacyFlagKey,
} from "@zerocode/shared/discordRpc";
import { msg } from "gt-react";

export const DISCORD_DEVELOPER_PORTAL_URL = "https://discord.com/developers/applications";

export const ACTIVITY_TYPE_LABELS: Readonly<Record<DiscordRpcActivityType, string>> = {
  playing: msg("Playing"),
  listening: msg("Listening to"),
  watching: msg("Watching"),
  competing: msg("Competing in"),
};

export const PRIVACY_PRESET_LABELS: Readonly<Record<DiscordRpcPrivacyPreset, string>> = {
  full: msg("Full"),
  balanced: msg("Balanced"),
  stealth: msg("Stealth"),
  custom: msg("Custom"),
};

export const PRIVACY_PRESET_DESCRIPTIONS: Readonly<Record<DiscordRpcPrivacyPreset, string>> = {
  full: msg("Shows project, thread title, branch, provider, and model."),
  balanced: msg("Shows project, provider, and model; hides thread title and branch."),
  stealth: msg("Shows ZeroCode only; hides project details and idle presence."),
  custom: msg("Uses your custom privacy toggles below."),
};

export const TEXT_MODE_LABELS: Readonly<Record<DiscordRpcTextMode, string>> = {
  auto: msg("Automatic"),
  custom: msg("Custom template"),
};

export const TIMESTAMP_MODE_LABELS: Readonly<Record<DiscordRpcTimestampMode, string>> = {
  session: msg("Session duration"),
  thread: msg("Current thread"),
  turn: msg("Active agent turn only"),
  off: msg("Hidden"),
};

export const IDLE_TIMEOUT_OPTIONS: ReadonlyArray<{
  readonly value: number;
  readonly label: string;
}> = [
  { value: 0, label: msg("Off", { $context: "idle timeout disabled" }) },
  { value: 5, label: msg("5 minutes") },
  { value: 10, label: msg("10 minutes") },
  { value: 15, label: msg("15 minutes") },
  { value: 30, label: msg("30 minutes") },
  { value: 60, label: msg("60 minutes") },
];

export type DiscordRpcPrivacySwitchSettingId =
  | "discord-rpc-show-project-name"
  | "discord-rpc-show-thread-title"
  | "discord-rpc-show-git-branch"
  | "discord-rpc-show-provider-name"
  | "discord-rpc-show-model-name"
  | "discord-rpc-show-agent-status"
  | "discord-rpc-show-super-project-count"
  | "discord-rpc-hide-in-private-projects"
  | "discord-rpc-hide-ephemeral"
  | "discord-rpc-hide-when-idle";

export const PRIVACY_SWITCH_ROWS: ReadonlyArray<{
  readonly settingId: DiscordRpcPrivacySwitchSettingId;
  readonly flagKey: DiscordRpcPrivacyFlagKey;
  readonly description: string;
}> = [
  {
    settingId: "discord-rpc-show-project-name",
    flagKey: "showProjectName",
    description: msg("Display the active project name on your Discord profile."),
  },
  {
    settingId: "discord-rpc-show-thread-title",
    flagKey: "showThreadTitle",
    description: msg("Include the current conversation title in your activity details."),
  },
  {
    settingId: "discord-rpc-show-git-branch",
    flagKey: "showGitBranch",
    description: msg("Include the checked-out Git branch name."),
  },
  {
    settingId: "discord-rpc-show-provider-name",
    flagKey: "showProviderName",
    description: msg("Show which coding agent provider is active."),
  },
  {
    settingId: "discord-rpc-show-model-name",
    flagKey: "showModelName",
    description: msg("Show the selected AI model name."),
  },
  {
    settingId: "discord-rpc-show-agent-status",
    flagKey: "showAgentStatus",
    description: msg("Show whether an agent is working, waiting for input, or idle."),
  },
  {
    settingId: "discord-rpc-show-super-project-count",
    flagKey: "showSuperProjectCount",
    description: msg("Show how many repositories are attached to a Super Project."),
  },
  {
    settingId: "discord-rpc-hide-in-private-projects",
    flagKey: "hideInPrivateProjects",
    description: msg(
      "Replace matching project names below with your placeholder and hide branch and thread details.",
    ),
  },
  {
    settingId: "discord-rpc-hide-ephemeral",
    flagKey: "hideInEphemeralThreads",
    description: msg("Mask project, branch, and thread details while using an ephemeral chat."),
  },
  {
    settingId: "discord-rpc-hide-when-idle",
    flagKey: "hideWhenIdle",
    description: msg("Clear your Discord activity automatically while you are idle."),
  },
];

export function isDiscordRpcActivityType(value: string | null): value is DiscordRpcActivityType {
  return (
    value === "playing" || value === "listening" || value === "watching" || value === "competing"
  );
}

export function isDiscordRpcTextMode(value: string | null): value is DiscordRpcTextMode {
  return value === "auto" || value === "custom";
}

export function isDiscordRpcTimestampMode(value: string | null): value is DiscordRpcTimestampMode {
  return value === "session" || value === "thread" || value === "turn" || value === "off";
}

export function addHiddenProjectPatternToSettings(
  settings: DiscordRpcSettings,
  rawPattern: string,
): { readonly next: DiscordRpcSettings; readonly added: boolean; readonly clearDraft: boolean } {
  const trimmed = rawPattern.trim().slice(0, 128);
  if (trimmed.length === 0) {
    return { next: settings, added: false, clearDraft: false };
  }
  if (settings.hiddenProjectNames.length >= MAX_DISCORD_RPC_HIDDEN_PROJECTS) {
    return { next: settings, added: false, clearDraft: false };
  }
  const exists = settings.hiddenProjectNames.some(
    (entry) => entry.toLowerCase() === trimmed.toLowerCase(),
  );
  if (exists) {
    return { next: settings, added: false, clearDraft: true };
  }
  const base = settings.hideInPrivateProjects
    ? settings
    : withDiscordRpcPrivacyFlag(settings, "hideInPrivateProjects", true);
  return {
    next: {
      ...base,
      hiddenProjectNames: [...base.hiddenProjectNames, trimmed],
    },
    added: true,
    clearDraft: true,
  };
}

export function removeHiddenProjectPatternFromSettings(
  settings: DiscordRpcSettings,
  pattern: string,
): DiscordRpcSettings {
  return {
    ...settings,
    hiddenProjectNames: settings.hiddenProjectNames.filter((entry) => entry !== pattern),
  };
}

export function toggleHiddenProjectPatternInSettings(
  settings: DiscordRpcSettings,
  projectName: string,
): DiscordRpcSettings {
  const exactMatch = settings.hiddenProjectNames.find(
    (entry) => entry.toLowerCase() === projectName.toLowerCase(),
  );
  if (exactMatch !== undefined) {
    return removeHiddenProjectPatternFromSettings(settings, exactMatch);
  }
  return addHiddenProjectPatternToSettings(settings, projectName).next;
}

export function appendTemplateToken(current: string, token: string): string | null {
  const separator = current.length === 0 || /\s$/.test(current) ? "" : " ";
  const next = `${current}${separator}${token}`;
  return next.length <= MAX_DISCORD_RPC_TEXT_LENGTH ? next : null;
}
