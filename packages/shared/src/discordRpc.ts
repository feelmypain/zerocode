import {
  MAX_DISCORD_RPC_BUTTON_LABEL_LENGTH,
  MAX_DISCORD_RPC_TEXT_LENGTH,
  type DiscordRpcActivityType,
  type DiscordRpcAgentStatus,
  type DiscordRpcPresenceContext,
  type DiscordRpcPrivacyPreset,
  type DiscordRpcResolvedActivity,
  type DiscordRpcResolvedButton,
  type DiscordRpcSettings,
  type DiscordRpcStatus,
} from "@zerocode/contracts/discord-rpc";

const DISCORD_RPC_ACTIVITY_TYPE_CODE: Readonly<Record<DiscordRpcActivityType, 0 | 2 | 3 | 5>> = {
  playing: 0,
  listening: 2,
  watching: 3,
  competing: 5,
};

export const DISCORD_RPC_TEMPLATE_VARIABLES = [
  "{project}",
  "{thread}",
  "{branch}",
  "{provider}",
  "{model}",
  "{status}",
  "{superProjectCount}",
] as const;

export type DiscordRpcPrivacyFlagKey =
  | "showProjectName"
  | "showThreadTitle"
  | "showGitBranch"
  | "showProviderName"
  | "showModelName"
  | "showAgentStatus"
  | "showSuperProjectCount"
  | "hideInPrivateProjects"
  | "hideInEphemeralThreads"
  | "hideWhenIdle";

export type DiscordRpcPrivacyFlags = Pick<DiscordRpcSettings, DiscordRpcPrivacyFlagKey>;

const PRIVACY_PRESET_KEYS = ["full", "balanced", "stealth"] as const;

const DISCORD_RPC_PRIVACY_PRESET_FLAGS: Readonly<
  Record<Exclude<DiscordRpcPrivacyPreset, "custom">, DiscordRpcPrivacyFlags>
> = {
  full: {
    showProjectName: true,
    showThreadTitle: true,
    showGitBranch: true,
    showProviderName: true,
    showModelName: true,
    showAgentStatus: true,
    showSuperProjectCount: true,
    hideInPrivateProjects: true,
    hideInEphemeralThreads: true,
    hideWhenIdle: false,
  },
  balanced: {
    showProjectName: true,
    showThreadTitle: false,
    showGitBranch: false,
    showProviderName: true,
    showModelName: true,
    showAgentStatus: true,
    showSuperProjectCount: true,
    hideInPrivateProjects: true,
    hideInEphemeralThreads: true,
    hideWhenIdle: false,
  },
  stealth: {
    showProjectName: false,
    showThreadTitle: false,
    showGitBranch: false,
    showProviderName: false,
    showModelName: false,
    showAgentStatus: false,
    showSuperProjectCount: false,
    hideInPrivateProjects: true,
    hideInEphemeralThreads: true,
    hideWhenIdle: true,
  },
};

const PRIVACY_FLAG_KEYS = Object.keys(
  DISCORD_RPC_PRIVACY_PRESET_FLAGS.balanced,
) as ReadonlyArray<DiscordRpcPrivacyFlagKey>;

export function inferDiscordRpcPrivacyPreset(
  flags: DiscordRpcPrivacyFlags,
): DiscordRpcPrivacyPreset {
  for (const preset of PRIVACY_PRESET_KEYS) {
    const expected = DISCORD_RPC_PRIVACY_PRESET_FLAGS[preset];
    if (PRIVACY_FLAG_KEYS.every((key) => flags[key] === expected[key])) {
      return preset;
    }
  }
  return "custom";
}

export function applyDiscordRpcPrivacyPreset(
  settings: DiscordRpcSettings,
  preset: Exclude<DiscordRpcPrivacyPreset, "custom">,
): DiscordRpcSettings {
  return {
    ...settings,
    privacyPreset: preset,
    ...DISCORD_RPC_PRIVACY_PRESET_FLAGS[preset],
  };
}

export function withDiscordRpcPrivacyFlag<K extends DiscordRpcPrivacyFlagKey>(
  settings: DiscordRpcSettings,
  key: K,
  value: DiscordRpcSettings[K],
): DiscordRpcSettings {
  const next: DiscordRpcSettings = {
    ...settings,
    [key]: value,
  };
  return {
    ...next,
    privacyPreset: inferDiscordRpcPrivacyPreset(next),
  };
}

function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

interface CompiledPrivacyPatternMatcher {
  readonly exact: ReadonlySet<string>;
  readonly globs: ReadonlyArray<RegExp>;
}

const compiledMatcherCache = new WeakMap<ReadonlyArray<string>, CompiledPrivacyPatternMatcher>();

function compilePrivacyMatcher(patterns: ReadonlyArray<string>): CompiledPrivacyPatternMatcher {
  const cached = compiledMatcherCache.get(patterns);
  if (cached) return cached;

  const exact = new Set<string>();
  const globs: RegExp[] = [];
  for (const rawPattern of patterns) {
    const pattern = rawPattern.trim().toLowerCase();
    if (pattern.length === 0) continue;
    if (pattern.includes("*")) {
      const regexSource = `^${pattern.split("*").map(escapeRegExp).join(".*")}$`;
      globs.push(new RegExp(regexSource));
    } else {
      exact.add(pattern);
    }
  }

  const compiled: CompiledPrivacyPatternMatcher = { exact, globs };
  compiledMatcherCache.set(patterns, compiled);
  return compiled;
}

/**
 * Matches a project name against user-defined privacy rules (case-insensitive).
 * Rules containing `*` act as wildcard globs (e.g. `client-*`, `*secret*`);
 * plain rules match the full project name case-insensitively.
 */
export function isProjectHiddenByDiscordPrivacy(
  projectName: string | null,
  patterns: ReadonlyArray<string>,
): boolean {
  const normalizedProject = projectName?.trim().toLowerCase() ?? "";
  if (normalizedProject.length === 0 || patterns.length === 0) return false;

  const matcher = compilePrivacyMatcher(patterns);
  if (matcher.exact.has(normalizedProject)) return true;
  return matcher.globs.some((regex) => regex.test(normalizedProject));
}

export function isValidDiscordRpcHttpsUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" && parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

export function isValidDiscordRpcImageValue(rawValue: string): boolean {
  const trimmed = rawValue.trim();
  if (trimmed.length === 0) return true;
  if (trimmed.includes("://")) {
    return isValidDiscordRpcHttpsUrl(trimmed);
  }
  return /^[a-zA-Z0-9._-]{1,128}$/.test(trimmed);
}

/**
 * Discord IPC rejects 1-character strings for details/state/tooltip fields and truncates
 * strings longer than 128 chars. Returns undefined when empty.
 */
export function sanitizeDiscordRpcText(
  value: string | null | undefined,
  maxLength = MAX_DISCORD_RPC_TEXT_LENGTH,
): string | undefined {
  if (!value) return undefined;
  const collapsed = value.replace(/\s+/g, " ").trim();
  if (collapsed.length === 0) return undefined;
  if (collapsed.length === 1) return `${collapsed} `;
  if (collapsed.length <= maxLength) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
}

function formatDiscordRpcAgentStatus(status: DiscordRpcAgentStatus): string {
  switch (status) {
    case "working":
      return "Agent working";
    case "waiting":
      return "Waiting for input";
    case "idle":
      return "Idle";
    case "browsing":
      return "Browsing workspace";
  }
}

export function formatDiscordRpcTemplate(
  template: string,
  variables: Readonly<Record<string, string>>,
): string {
  let rendered = template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, token: string) => {
    if (token in variables) {
      return variables[token] ?? "";
    }
    return match;
  });

  // Remove empty parentheticals / brackets left behind by omitted variables like "({model})".
  rendered = rendered.replace(/\(\s*\)|\[\s*\]/g, "");
  // Collapse repeated separators when a middle variable is redacted.
  rendered = rendered.replace(/\s*([·•|—/-])\s*(?:[·•|—/-]\s*)+/g, " $1 ");
  // Trim dangling leading/trailing separators and whitespace.
  rendered = rendered.replace(/^\s*[·•|—:-]+\s*|\s*[·•|—:-]+\s*$/g, "");
  return rendered.replace(/\s+/g, " ").trim();
}

export type DiscordRpcAuditField =
  | "project"
  | "thread"
  | "branch"
  | "provider"
  | "model"
  | "status"
  | "superProjectCount"
  | "timestamp";

export interface DiscordRpcResolvedVariables {
  readonly project: string;
  readonly thread: string;
  readonly branch: string;
  readonly provider: string;
  readonly model: string;
  readonly status: string;
  readonly superProjectCount: string;
}

export interface DiscordRpcEnricherContext {
  readonly settings: DiscordRpcSettings;
  readonly context: DiscordRpcPresenceContext;
  readonly variables: DiscordRpcResolvedVariables;
  readonly isIdle: boolean;
  readonly maskedByPrivateProject: boolean;
  readonly maskedByEphemeral: boolean;
}

export type DiscordRpcActivityEnricher = (
  activity: DiscordRpcResolvedActivity,
  meta: DiscordRpcEnricherContext,
) => DiscordRpcResolvedActivity;

export interface BuildDiscordRpcActivityOptions {
  readonly enrichers?: ReadonlyArray<DiscordRpcActivityEnricher>;
}

export interface DiscordRpcBuildResult {
  readonly visible: boolean;
  readonly activity: DiscordRpcResolvedActivity | null;
  readonly visibleFields: ReadonlyArray<DiscordRpcAuditField>;
  readonly redactedFields: ReadonlyArray<DiscordRpcAuditField>;
  readonly maskedByPrivateProject: boolean;
  readonly maskedByEphemeral: boolean;
  readonly hiddenByIdle: boolean;
}

interface ResolvedPresenceFields {
  readonly variables: DiscordRpcResolvedVariables;
  readonly visibleFields: DiscordRpcAuditField[];
  readonly redactedFields: DiscordRpcAuditField[];
  readonly maskedByPrivateProject: boolean;
  readonly maskedByEphemeral: boolean;
}

function resolvePresenceFields(
  settings: DiscordRpcSettings,
  context: DiscordRpcPresenceContext,
  isIdle: boolean,
): ResolvedPresenceFields {
  const maskedByPrivateProject =
    settings.hideInPrivateProjects &&
    isProjectHiddenByDiscordPrivacy(context.projectName, settings.hiddenProjectNames);
  const maskedByEphemeral = settings.hideInEphemeralThreads && context.isEphemeralThread;
  const isMaskedContext = maskedByPrivateProject || maskedByEphemeral;

  const visibleFields: DiscordRpcAuditField[] = [];
  const redactedFields: DiscordRpcAuditField[] = [];
  const placeholder = settings.hiddenProjectPlaceholder.trim() || "Private project";

  const resolveField = (
    field: DiscordRpcAuditField,
    rawValue: string | null | undefined,
    allowed: boolean,
    fallbackWhenRedacted = "",
  ): string => {
    const trimmed = rawValue?.trim() ?? "";
    if (trimmed.length === 0) return "";
    if (!allowed) {
      redactedFields.push(field);
      return fallbackWhenRedacted;
    }
    visibleFields.push(field);
    return trimmed;
  };

  const project = resolveField(
    "project",
    context.projectName,
    settings.showProjectName && !isMaskedContext,
    isMaskedContext && settings.showProjectName ? placeholder : "",
  );
  const thread = resolveField(
    "thread",
    context.threadTitle,
    settings.showThreadTitle && !isMaskedContext,
  );
  const branch = resolveField("branch", context.branch, settings.showGitBranch && !isMaskedContext);
  const provider = resolveField("provider", context.providerName, settings.showProviderName);
  const model = resolveField("model", context.modelName, settings.showModelName);
  const status = resolveField(
    "status",
    formatDiscordRpcAgentStatus(isIdle ? "idle" : context.agentStatus),
    settings.showAgentStatus,
  );
  const superProjectCount = resolveField(
    "superProjectCount",
    context.isSuperProject && context.superProjectCount > 1
      ? `${context.superProjectCount} repos`
      : null,
    settings.showSuperProjectCount && !isMaskedContext,
  );

  return {
    variables: {
      project,
      thread,
      branch,
      provider,
      model,
      status,
      superProjectCount,
    },
    visibleFields,
    redactedFields,
    maskedByPrivateProject,
    maskedByEphemeral,
  };
}

function resolveActivityLines(
  settings: DiscordRpcSettings,
  variables: DiscordRpcResolvedVariables,
  isIdle: boolean,
): { readonly details: string | undefined; readonly state: string | undefined } {
  if (isIdle) {
    const details = sanitizeDiscordRpcText(settings.idleText) ?? "Idle in ZeroCode";
    const state =
      settings.showProjectName && variables.project
        ? sanitizeDiscordRpcText(
            variables.branch ? `${variables.project} (${variables.branch})` : variables.project,
          )
        : undefined;
    return { details, state };
  }

  const templateRecord: Readonly<Record<string, string>> = {
    project: variables.project,
    thread: variables.thread,
    branch: variables.branch,
    provider: variables.provider,
    model: variables.model,
    status: variables.status,
    superProjectCount: variables.superProjectCount,
  };

  let details: string | undefined;
  if (settings.detailsMode === "custom") {
    details = sanitizeDiscordRpcText(
      formatDiscordRpcTemplate(settings.customDetailsTemplate, templateRecord),
    );
  } else {
    const autoParts: string[] = [];
    if (variables.project) {
      autoParts.push(
        variables.superProjectCount
          ? `${variables.project} · Super Project (${variables.superProjectCount})`
          : `Working on ${variables.project}`,
      );
    } else if (variables.superProjectCount) {
      autoParts.push(`Super Project (${variables.superProjectCount})`);
    }
    if (variables.branch) {
      autoParts.push(`on ${variables.branch}`);
    }
    if (variables.thread) {
      autoParts.push(variables.thread);
    }
    details = sanitizeDiscordRpcText(
      autoParts.length > 0 ? autoParts.join(" · ") : "Coding with AI agents",
    );
  }

  let state: string | undefined;
  if (settings.stateMode === "custom") {
    state = sanitizeDiscordRpcText(
      formatDiscordRpcTemplate(settings.customStateTemplate, templateRecord),
    );
  } else {
    const providerModel =
      variables.provider && variables.model
        ? `${variables.provider} (${variables.model})`
        : variables.provider || variables.model;
    const stateParts = [variables.status, providerModel].filter((part) => part.length > 0);
    state = sanitizeDiscordRpcText(
      stateParts.length > 0 ? stateParts.join(" · ") : "Using ZeroCode",
    );
  }

  return { details, state };
}

function resolveStartTimestamp(
  settings: DiscordRpcSettings,
  context: DiscordRpcPresenceContext,
): number | undefined {
  switch (settings.timestampMode) {
    case "session":
      return context.sessionStartedAtMs > 0
        ? Math.floor(context.sessionStartedAtMs / 1000)
        : undefined;
    case "thread": {
      const ts = context.threadStartedAtMs ?? context.sessionStartedAtMs;
      return ts > 0 ? Math.floor(ts / 1000) : undefined;
    }
    case "turn":
      return context.agentStatus === "working" &&
        context.turnStartedAtMs &&
        context.turnStartedAtMs > 0
        ? Math.floor(context.turnStartedAtMs / 1000)
        : undefined;
    case "off":
      return undefined;
  }
}

function resolveActivityAssets(
  settings: DiscordRpcSettings,
  variables: DiscordRpcResolvedVariables,
): Pick<
  DiscordRpcResolvedActivity,
  "largeImageKey" | "largeImageText" | "smallImageKey" | "smallImageText"
> {
  const trimmedLargeKey = settings.largeImageKey.trim();
  const largeImageKey =
    trimmedLargeKey.length > 0 && isValidDiscordRpcImageValue(trimmedLargeKey)
      ? trimmedLargeKey
      : undefined;
  const largeImageText = sanitizeDiscordRpcText(settings.largeImageText);

  let smallImageKey: string | undefined;
  let smallImageText: string | undefined;
  if (settings.showSmallImage) {
    const trimmedSmallKey = settings.smallImageKey.trim();
    if (trimmedSmallKey.length > 0 && isValidDiscordRpcImageValue(trimmedSmallKey)) {
      smallImageKey = trimmedSmallKey;
    }
    const explicitSmallText = sanitizeDiscordRpcText(settings.smallImageText);
    const derivedSmallText = sanitizeDiscordRpcText(
      variables.provider && variables.model
        ? `${variables.provider} · ${variables.model}`
        : variables.provider || variables.model || variables.status,
    );
    smallImageText = explicitSmallText ?? derivedSmallText;
  }

  return {
    ...(largeImageKey !== undefined ? { largeImageKey } : {}),
    ...(largeImageText !== undefined ? { largeImageText } : {}),
    ...(smallImageKey !== undefined ? { smallImageKey } : {}),
    ...(smallImageText !== undefined ? { smallImageText } : {}),
  };
}

function resolveActivityButtons(
  settings: DiscordRpcSettings,
): ReadonlyArray<DiscordRpcResolvedButton> {
  if (!settings.showButtons) return [];
  const candidates = [
    { label: settings.button1Label, url: settings.button1Url },
    { label: settings.button2Label, url: settings.button2Url },
  ];
  const buttons: DiscordRpcResolvedButton[] = [];
  for (const candidate of candidates) {
    const label = sanitizeDiscordRpcText(candidate.label, MAX_DISCORD_RPC_BUTTON_LABEL_LENGTH);
    const url = candidate.url.trim();
    if (label && isValidDiscordRpcHttpsUrl(url)) {
      buttons.push({ label, url });
    }
  }
  return buttons;
}

export function buildDiscordRpcActivity(
  settings: DiscordRpcSettings,
  context: DiscordRpcPresenceContext,
  options?: BuildDiscordRpcActivityOptions,
): DiscordRpcBuildResult {
  if (!settings.enabled) {
    return {
      visible: false,
      activity: null,
      visibleFields: [],
      redactedFields: [],
      maskedByPrivateProject: false,
      maskedByEphemeral: false,
      hiddenByIdle: false,
    };
  }

  const isIdle = context.isUserIdle && context.agentStatus !== "working";
  if (isIdle && settings.hideWhenIdle) {
    return {
      visible: false,
      activity: null,
      visibleFields: [],
      redactedFields: [],
      maskedByPrivateProject: false,
      maskedByEphemeral: false,
      hiddenByIdle: true,
    };
  }

  const { variables, visibleFields, redactedFields, maskedByPrivateProject, maskedByEphemeral } =
    resolvePresenceFields(settings, context, isIdle);

  const { details, state } = resolveActivityLines(settings, variables, isIdle);
  const startTimestampSec = resolveStartTimestamp(settings, context);
  if (settings.timestampMode === "off") {
    redactedFields.push("timestamp");
  } else if (startTimestampSec !== undefined) {
    visibleFields.push("timestamp");
  }

  const assets = resolveActivityAssets(settings, variables);
  const buttons = resolveActivityButtons(settings);

  let activity: DiscordRpcResolvedActivity = {
    type: DISCORD_RPC_ACTIVITY_TYPE_CODE[settings.activityType],
    ...(details !== undefined ? { details } : {}),
    ...(state !== undefined ? { state } : {}),
    ...(startTimestampSec !== undefined ? { startTimestampSec } : {}),
    ...assets,
    ...(buttons.length > 0 ? { buttons } : {}),
  };

  if (options?.enrichers && options.enrichers.length > 0) {
    const meta: DiscordRpcEnricherContext = {
      settings,
      context,
      variables,
      isIdle,
      maskedByPrivateProject,
      maskedByEphemeral,
    };
    for (const enricher of options.enrichers) {
      activity = enricher(activity, meta);
    }
  }

  return {
    visible: true,
    activity,
    visibleFields,
    redactedFields,
    maskedByPrivateProject,
    maskedByEphemeral,
    hiddenByIdle: false,
  };
}

export function areDiscordRpcActivitiesEqual(
  left: DiscordRpcResolvedActivity | null,
  right: DiscordRpcResolvedActivity | null,
): boolean {
  if (left === right) return true;
  if (left === null || right === null) return false;
  if (
    left.type !== right.type ||
    left.details !== right.details ||
    left.state !== right.state ||
    left.startTimestampSec !== right.startTimestampSec ||
    left.largeImageKey !== right.largeImageKey ||
    left.largeImageText !== right.largeImageText ||
    left.smallImageKey !== right.smallImageKey ||
    left.smallImageText !== right.smallImageText
  ) {
    return false;
  }
  const leftButtons = left.buttons;
  const rightButtons = right.buttons;
  if (leftButtons === rightButtons) return true;
  if (!leftButtons || !rightButtons || leftButtons.length !== rightButtons.length) return false;
  for (let index = 0; index < leftButtons.length; index += 1) {
    const a = leftButtons[index];
    const b = rightButtons[index];
    if (a?.label !== b?.label || a?.url !== b?.url) return false;
  }
  return true;
}

export function areDiscordRpcStatusesEqual(
  left: DiscordRpcStatus,
  right: DiscordRpcStatus,
): boolean {
  if (left === right) return true;
  return (
    left.connectionState === right.connectionState &&
    left.transport === right.transport &&
    left.discordUsername === right.discordUsername &&
    left.discordUserId === right.discordUserId &&
    left.ipcSlot === right.ipcSlot &&
    left.lastError === right.lastError &&
    left.lastUpdatedAt === right.lastUpdatedAt &&
    areDiscordRpcActivitiesEqual(left.activeActivity, right.activeActivity)
  );
}
