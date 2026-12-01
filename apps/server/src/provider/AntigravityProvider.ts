import { resolveProviderProbeTimeoutMs } from "@zerocode/provider-core/server/snapshotProbe";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  ProviderDriverKind,
  type AntigravitySettings,
  type ProviderSetupError,
  type RuntimeMode,
  type ServerProvider,
  type ServerProviderModel,
  type ServerProviderSlashCommand,
} from "@zerocode/contracts";
import { createModelCapabilities } from "@zerocode/shared/model";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";

import type * as AcpSessionRuntime from "@zerocode/provider-acp/server/AcpSessionRuntime";
import { parseSessionModeState } from "@zerocode/provider-acp/server/runtimeModel";
import { acpProviderOptionDescriptors } from "@zerocode/provider-acp/server/sessionConfig";
import {
  DeferringFailedCheck,
  makeManagedServerProvider,
} from "@zerocode/provider-core/server/managedProvider";
import { resolveUsageLimitsAfterProbe } from "@zerocode/provider-core/server/usageLimits";
import {
  makeManualOnlyProviderMaintenanceCapabilities,
  type ProviderMaintenanceCapabilities,
} from "@zerocode/provider-core/server/maintenanceResolver";
import {
  buildServerProvider,
  isCommandMissingCause,
  type ServerProviderDraft,
} from "@zerocode/provider-core/server/snapshotProbe";

import { antigravityThinkingConfig } from "./acp/AntigravityAcpSupport.ts";

const EMPTY_MODEL_CAPABILITIES = createModelCapabilities({ optionDescriptors: [] });
const MAX_WORKSPACE_SNAPSHOTS = 32;
const HEALTH_CHECK_TIMEOUT_MS = 90_000;
const SIGN_IN_MESSAGE = "Sign in with Google to use Antigravity.";
const AUTH_UNCHECKED_MESSAGE =
  "Antigravity is installed. Google account access is not checked yet.";

type SessionSetupResult = Pick<
  AcpSessionRuntime.AcpSessionRuntimeStartResult["sessionSetupResult"],
  "configOptions" | "models"
>;

export type AntigravityThinkingConfig = NonNullable<ReturnType<typeof antigravityThinkingConfig>>;

/** Thinking options each model reported when selected; `null` means it has none. */
export type AntigravityThinkingLevels = ReadonlyMap<string, AntigravityThinkingConfig | null>;

function thinkingCapabilities(config: AntigravityThinkingConfig | null | undefined) {
  const descriptor = config
    ? acpProviderOptionDescriptors({ configOptions: [config], modeState: undefined })[0]
    : undefined;
  if (descriptor?.type !== "select") return EMPTY_MODEL_CAPABILITIES;
  return createModelCapabilities({ optionDescriptors: [descriptor] });
}

function selectOptionValues(config: AntigravityThinkingConfig): ReadonlyArray<string> {
  return config.options.flatMap((entry) =>
    "value" in entry ? [entry.value] : entry.options.map((option) => option.value),
  );
}

function mergeLiveThinkingConfig(
  existing: AntigravityThinkingConfig | null | undefined,
  next: AntigravityThinkingConfig | null,
): AntigravityThinkingConfig | null | undefined {
  if (existing === undefined) return undefined;
  if (next === null) return null;
  if (existing === null) return undefined;
  return selectOptionValues(next).includes(existing.currentValue)
    ? { ...next, currentValue: existing.currentValue }
    : next;
}

function sessionModelSlug(setup: SessionSetupResult): string | undefined {
  const config = setup.configOptions?.find(
    (option) => option.id === "model" || option.category === "model",
  );
  return config?.type === "select" ? config.currentValue : setup.models?.currentModelId;
}

export function buildAntigravityModelsFromSession(
  setup: SessionSetupResult,
  thinkingLevels: AntigravityThinkingLevels = new Map(),
  options?: {
    readonly defaultModel?: string | undefined;
    readonly authoritative?: boolean;
  },
): ReadonlyArray<ServerProviderModel> {
  const config = setup.configOptions?.find(
    (option) => option.id === "model" || option.category === "model",
  );
  const currentValue =
    config?.type === "select" ? config.currentValue : setup.models?.currentModelId;
  const entries =
    config?.type === "select"
      ? config.options.flatMap((entry) => ("value" in entry ? [entry] : entry.options))
      : config === undefined
        ? (setup.models?.availableModels.map((model) => ({
            value: model.modelId,
            name: model.name,
          })) ?? [])
        : [];
  const authoritative = options?.authoritative ?? true;
  const defaultModel =
    options?.defaultModel !== undefined
      ? entries.some((entry) => entry.value === options.defaultModel)
        ? options.defaultModel
        : currentValue
      : authoritative
        ? currentValue
        : undefined;
  const currentThinking = antigravityThinkingConfig(setup.configOptions);
  const seen = new Set<string>();
  // The agent can list two IDs under one name; label the later ones so the picker tells them apart.
  const names = new Set<string>();
  return entries.flatMap((entry): ServerProviderModel[] => {
    if (!entry.value.trim() || seen.has(entry.value)) return [];
    seen.add(entry.value);
    const baseName = entry.name.trim() ? entry.name : entry.value;
    const name = names.has(baseName) ? `${baseName} (${entry.value})` : baseName;
    names.add(baseName);
    const observed =
      authoritative && entry.value === currentValue
        ? (currentThinking ?? null)
        : thinkingLevels.get(entry.value);
    return [
      {
        slug: entry.value,
        name,
        isCustom: false,
        ...(entry.value === defaultModel
          ? { isDefault: true, aliases: [ANTIGRAVITY_DEFAULT_MODEL] }
          : {}),
        // Levels differ per model; an unobserved model reports none so the registry keeps its cached ones.
        capabilities: thinkingCapabilities(observed),
      },
    ];
  });
}

function nativeCommands(
  commands: ReadonlyArray<EffectAcpSchema.AvailableCommand>,
): ReadonlyArray<ServerProviderSlashCommand> {
  const seen = new Set<string>();
  return commands.flatMap((command): ServerProviderSlashCommand[] => {
    if (!command.name.trim() || seen.has(command.name)) return [];
    seen.add(command.name);
    const description = command.description.trim();
    const hint = command.input?.hint.trim();
    return [
      {
        name: command.name,
        ...(description ? { description } : {}),
        ...(hint ? { input: { hint } } : {}),
      },
    ];
  });
}

function isMissingInstallation(error: EffectAcpErrors.AcpError | ProviderSetupError): boolean {
  if (error._tag === "AcpSpawnError") {
    return (
      isCommandMissingCause(error.cause) ||
      (Predicate.isObject(error.cause) && error.cause.code === "ENOENT")
    );
  }
  return (
    error._tag === "ProviderSetupError" &&
    error.operation === "resolve" &&
    /not installed|missing|incomplete|changed on disk|does not publish/i.test(error.detail)
  );
}

interface AntigravityProviderState {
  readonly draft: ServerProviderDraft;
  readonly authRevision: number;
  readonly probePublishId: number;
}

interface AntigravityProviderOptions {
  readonly environment?: NodeJS.ProcessEnv;
  readonly stampIdentity: (snapshot: ServerProviderDraft) => Effect.Effect<ServerProvider>;
  readonly probe: Effect.Effect<
    EffectAcpSchema.InitializeResponse,
    EffectAcpErrors.AcpError | ProviderSetupError
  >;
  readonly checkUsageLimits?: Effect.Effect<ServerProvider["usageLimits"], never>;
  readonly invalidateUsageCache?: Effect.Effect<void, never>;
  readonly supportsTextGeneration: Effect.Effect<boolean>;
  readonly maintenanceCapabilities?: ProviderMaintenanceCapabilities;
  readonly auth?: { readonly type: string; readonly label: string };
  /** Modes the last session advertised, saved because initialize alone does not report them. */
  readonly rememberedRuntimeModes?: ReadonlyArray<RuntimeMode>;
  readonly rememberRuntimeModes?: (modes: ReadonlyArray<RuntimeMode>) => Effect.Effect<void>;
  /** Saved across restarts so Turn 1 /goal guards know before the first session emits commands. */
  readonly rememberedSupportsNativeGoals?: boolean;
  readonly rememberSupportsNativeGoals?: (supported: boolean) => Effect.Effect<void>;
  /** Observed per-model thinking levels persisted so effort controls survive restarts. */
  readonly rememberedThinkingLevels?: AntigravityThinkingLevels;
  readonly rememberThinkingLevels?: (levels: AntigravityThinkingLevels) => Effect.Effect<void>;
}

const RUNTIME_MODES_WITHOUT_AUTO = [
  "approval-required",
  "auto-accept-edits",
  "full-access",
] as const;

/** Auto is offered only where the session advertises agy's own Auto; elsewhere it runs Supervised. */
function antigravityRuntimeModes(
  sessionSetupResult: AcpSessionRuntime.AcpSessionRuntimeStartResult["sessionSetupResult"],
): ReadonlyArray<RuntimeMode> {
  return parseSessionModeState(sessionSetupResult)?.availableModes.some(
    (mode) => mode.id === "auto",
  )
    ? ["approval-required", "auto-accept-edits", "auto", "full-access"]
    : RUNTIME_MODES_WITHOUT_AUTO;
}

function mergeProbedUsageLimits(input: {
  readonly published: ServerProvider["usageLimits"];
  readonly probed: ServerProvider["usageLimits"] | undefined;
  readonly authStatus: ServerProvider["auth"]["status"];
  readonly missingInstallation: boolean;
}): ServerProvider["usageLimits"] {
  if (input.missingInstallation || input.authStatus === "unauthenticated") {
    return undefined;
  }
  if (input.probed === undefined) {
    return input.published;
  }
  const resolved = resolveUsageLimitsAfterProbe({
    published: input.published,
    probed: input.probed,
  });
  if (resolved?.unavailable?.reason === "unsupported" && input.authStatus !== "authenticated") {
    return undefined;
  }
  return resolved;
}

export const makeAntigravityProvider = Effect.fn("makeAntigravityProvider")(function* (
  settings: AntigravitySettings,
  options: AntigravityProviderOptions,
) {
  const providerScope = yield* Effect.scope;
  const usesCredentials =
    options.auth?.type === "gemini-api-key" || options.auth?.type === "agent-platform";
  const signInMessage = usesCredentials
    ? `Connect with ${options.auth.label} to use Antigravity and load models.`
    : SIGN_IN_MESSAGE;
  const authUncheckedMessage = usesCredentials
    ? `Antigravity is installed. Connect with ${options.auth.label} to load models.`
    : AUTH_UNCHECKED_MESSAGE;
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const initialDraft = {
    ...buildServerProvider({
      presentation: {
        displayName: "Antigravity",
        showInteractionModeToggle: false,
        supportedRuntimeModes: options.rememberedRuntimeModes ?? RUNTIME_MODES_WITHOUT_AUTO,
      },
      enabled: settings.enabled,
      checkedAt,
      models: [],
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown", ...(options.auth ? { type: options.auth.type } : {}) },
        message: settings.enabled
          ? "Checking Antigravity availability."
          : "Antigravity is disabled in ZeroCode settings.",
      },
    }),
    setup: { canAuthenticate: true, canInstall: true },
    supportsConversationRollback: true,
    supportsTextGeneration: false,
    workspaceSnapshots: [],
  } satisfies ServerProviderDraft;
  const metadata = yield* SubscriptionRef.make<AntigravityProviderState>({
    draft: initialDraft,
    authRevision: 0,
    probePublishId: 0,
  });
  // Skills from the registry's last scan of each folder. A folder without them stays pending so it is scanned.
  const discoveredSkills = new Map<string, ServerProvider["skills"]>();
  // Commands of folders whose draft entry a skill scan dropped, so later scans still report them.
  const workspaceCommands = new Map<string, ServerProvider["slashCommands"]>();
  const thinkingLevels = new Map<string, AntigravityThinkingConfig | null>(
    options.rememberedThinkingLevels,
  );
  let nativeGoalsSupported = settings.enabled && options.rememberedSupportsNativeGoals === true;
  let defaultModelSlug: string | undefined;
  const updateSupportsNativeGoals = Effect.fn("AntigravityProvider.updateSupportsNativeGoals")(
    function* (next: boolean) {
      if (nativeGoalsSupported === next) return;
      nativeGoalsSupported = next;
      if (options.rememberSupportsNativeGoals) {
        yield* options.rememberSupportsNativeGoals(next);
      }
    },
  );
  const observeThinkingLevels = (
    configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | null | undefined,
    authoritative: boolean,
  ): boolean => {
    const model = configOptions?.find(
      (option) => option.id === "model" || option.category === "model",
    );
    if (model?.type !== "select" || !model.currentValue) return false;
    const next = antigravityThinkingConfig(configOptions) ?? null;
    const previous = thinkingLevels.get(model.currentValue);
    if (authoritative) {
      if (previous !== undefined && Equal.equals(previous, next)) return false;
      thinkingLevels.set(model.currentValue, next);
      return true;
    }
    const merged = mergeLiveThinkingConfig(previous, next);
    if (merged === undefined || (previous !== undefined && Equal.equals(previous, merged))) {
      return false;
    }
    thinkingLevels.set(model.currentValue, merged);
    return true;
  };
  const persistThinkingLevels = () =>
    options.rememberThinkingLevels
      ? options.rememberThinkingLevels(new Map(thinkingLevels))
      : Effect.void;
  const rememberRuntimeModes = Effect.fn("AntigravityProvider.rememberRuntimeModes")(function* (
    previous: ReadonlyArray<RuntimeMode> | undefined,
    next: ReadonlyArray<RuntimeMode>,
  ) {
    if (options.rememberRuntimeModes && previous?.join() !== next.join()) {
      yield* options.rememberRuntimeModes(next);
    }
  });
  const getSnapshot = SubscriptionRef.get(metadata).pipe(
    Effect.flatMap((state) => options.stampIdentity(state.draft)),
  );

  const checkProvider = Effect.fn("checkAntigravityProvider")(function* () {
    if (!settings.enabled) return yield* getSnapshot;
    const before = yield* SubscriptionRef.get(metadata);
    const timeoutMs = resolveProviderProbeTimeoutMs(
      "antigravity",
      HEALTH_CHECK_TIMEOUT_MS,
      options.environment,
    );
    const result = yield* options.probe.pipe(Effect.timeoutOption(timeoutMs), Effect.result);
    const initialized =
      Result.isSuccess(result) && Option.isSome(result.success) ? result.success.value : undefined;
    const version = initialized?.agentInfo?.version;
    const failure = Result.isFailure(result) ? result.failure : undefined;
    const missingInstallation = failure !== undefined && isMissingInstallation(failure);
    const errorMessage =
      initialized !== undefined
        ? undefined
        : failure?._tag === "ProviderSetupError"
          ? failure.detail.trim() || "Antigravity could not complete its local health check."
          : missingInstallation
            ? "Antigravity ACP runtime is not installed or its executable could not be found."
            : failure
              ? "Antigravity could not complete its local health check."
              : `Antigravity did not respond to its local health check within ${timeoutMs / 1_000} seconds.`;
    const supportsTextGeneration =
      initialized !== undefined ? yield* options.supportsTextGeneration : false;
    const probedUsageLimits =
      initialized !== undefined &&
      before.draft.auth.status !== "unauthenticated" &&
      options.checkUsageLimits !== undefined
        ? yield* options.checkUsageLimits
        : undefined;
    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    const applyCheck = (state: AntigravityProviderState) => {
      if (state.authRevision !== before.authRevision) return state;
      const { message: _previousMessage, usageLimits: previousUsageLimits, ...draft } = state.draft;
      const authenticated = draft.auth.status === "authenticated";
      const usageLimits = mergeProbedUsageLimits({
        published: previousUsageLimits,
        probed: probedUsageLimits,
        authStatus: draft.auth.status,
        missingInstallation,
      });
      const message =
        errorMessage ??
        (authenticated
          ? undefined
          : draft.auth.status === "unauthenticated"
            ? signInMessage
            : authUncheckedMessage);
      return {
        ...state,
        draft: {
          ...draft,
          installed: !missingInstallation,
          // Lightweight custom-launcher probes lack versions; preserve the real handshake's version.
          version: version === "unknown" ? draft.version : version || draft.version,
          status: errorMessage ? "error" : authenticated ? "ready" : "warning",
          checkedAt: updatedAt,
          ...(missingInstallation
            ? {
                models: [],
                slashCommands: [],
                skills: [],
                workspaceSnapshots: [],
                supportsTextGeneration: false,
              }
            : {}),
          ...(initialized !== undefined
            ? {
                supportsTextGeneration:
                  supportsTextGeneration && draft.auth.status !== "unauthenticated",
              }
            : {}),
          ...(usageLimits !== undefined ? { usageLimits } : {}),
          ...(message ? { message } : {}),
        },
      } satisfies AntigravityProviderState;
    };
    // This state is published as it changes, so a failure the managed provider discards stays out.
    const deferFailure = errorMessage !== undefined && (yield* DeferringFailedCheck);
    const [next, clearedInstallation] = yield* SubscriptionRef.modifySome(metadata, (state) => {
      const checked = applyCheck(state);
      const stored =
        deferFailure && state.draft.status === "ready"
          ? state
          : checked === state
            ? state
            : { ...checked, probePublishId: state.probePublishId + 1 };
      return [
        [checked, missingInstallation && stored !== state] as const,
        stored === state ? Option.none() : Option.some(stored),
      ];
    });
    if (clearedInstallation) {
      yield* updateSupportsNativeGoals(false);
    }
    return yield* options.stampIdentity(next.draft);
  });

  const maintenanceCapabilities =
    options.maintenanceCapabilities ??
    makeManualOnlyProviderMaintenanceCapabilities({
      provider: ProviderDriverKind.make("antigravity"),
      packageName: null,
    });
  const checkUsageLimits = options.checkUsageLimits
    ? Effect.gen(function* () {
        const before = yield* SubscriptionRef.get(metadata);
        if (
          !settings.enabled ||
          !before.draft.installed ||
          before.draft.auth.status === "unauthenticated"
        ) {
          return undefined;
        }
        const probed = yield* options.checkUsageLimits!;
        return yield* SubscriptionRef.modifySome(metadata, (state) => {
          if (state.authRevision !== before.authRevision) {
            return [state.draft.usageLimits, Option.none()] as const;
          }
          const { usageLimits: previousUsageLimits, ...draft } = state.draft;
          const nextUsageLimits = mergeProbedUsageLimits({
            published: previousUsageLimits,
            probed,
            authStatus: draft.auth.status,
            missingInstallation: !draft.installed,
          });
          if (Equal.equals(previousUsageLimits, nextUsageLimits)) {
            return [nextUsageLimits, Option.none()] as const;
          }
          return [
            nextUsageLimits,
            Option.some({
              ...state,
              draft: {
                ...draft,
                ...(nextUsageLimits !== undefined ? { usageLimits: nextUsageLimits } : {}),
              },
            }),
          ] as const;
        });
      })
    : undefined;

  const managed = yield* makeManagedServerProvider({
    resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
    getSettings: Effect.succeed(settings),
    streamSettings: Stream.empty,
    haveSettingsChanged: () => false,
    initialSnapshot: () => getSnapshot,
    checkProvider: checkProvider(),
    ...(checkUsageLimits ? { checkUsageLimits } : {}),
    ...(options.invalidateUsageCache ? { invalidateUsageCache: options.invalidateUsageCache } : {}),
    enrichSnapshot: Effect.fn("AntigravityProvider.enrichSnapshot")(function* ({
      publishSnapshot,
    }) {
      let seenProbePublishId = (yield* SubscriptionRef.get(metadata)).probePublishId;
      yield* SubscriptionRef.changes(metadata).pipe(
        Stream.runForEach((state) => {
          if (state.probePublishId !== seenProbePublishId) {
            seenProbePublishId = state.probePublishId;
            return Effect.void;
          }
          return options.stampIdentity(state.draft).pipe(Effect.flatMap(publishSnapshot));
        }),
      );
    }),
  });

  const onSessionStarted = Effect.fn("AntigravityProvider.onSessionStarted")(function* (
    started: AcpSessionRuntime.AcpSessionRuntimeStartResult,
    cwd?: string,
    session?: { readonly resumed?: boolean },
  ) {
    if (!settings.enabled) return;
    const authoritative = session?.resumed !== true;
    if (authoritative) {
      const modelSlug = sessionModelSlug(started.sessionSetupResult);
      if (modelSlug) defaultModelSlug = modelSlug;
    }
    const thinkingChanged = observeThinkingLevels(
      started.sessionSetupResult.configOptions,
      authoritative,
    );
    const before = yield* SubscriptionRef.get(metadata);
    const supportsTextGeneration = yield* options.supportsTextGeneration;
    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    const supportedRuntimeModes = antigravityRuntimeModes(started.sessionSetupResult);
    const [previousModes, shouldRefreshUsage] = yield* SubscriptionRef.modify(metadata, (state) => {
      if (
        state.authRevision !== before.authRevision &&
        state.draft.auth.status === "unauthenticated"
      ) {
        return [[supportedRuntimeModes, false] as const, state] as const;
      }
      const { message: _previousMessage, ...draft } = state.draft;
      const workspaces = draft.workspaceSnapshots ?? [];
      const workspace = cwd ? workspaces.find((entry) => entry.cwd === cwd) : undefined;
      const skills = cwd ? discoveredSkills.get(cwd) : undefined;
      const needsUsageRefresh =
        options.checkUsageLimits !== undefined &&
        (draft.auth.status === "unauthenticated" ||
          draft.usageLimits === undefined ||
          (draft.usageLimits.unavailable !== undefined &&
            draft.usageLimits.unavailable.reason !== "unsupported"));
      const next = {
        authRevision: state.authRevision + 1,
        probePublishId: state.probePublishId,
        draft: {
          ...draft,
          installed: true,
          status: "ready",
          version: started.initializeResult.agentInfo?.version || draft.version,
          auth: {
            status: "authenticated",
            type: options.auth?.type ?? "oauth-personal",
            label: options.auth?.label ?? "Google account",
          },
          checkedAt: updatedAt,
          models: buildAntigravityModelsFromSession(started.sessionSetupResult, thinkingLevels, {
            defaultModel: defaultModelSlug,
            authoritative,
          }),
          supportedRuntimeModes,
          supportsTextGeneration,
          ...(cwd
            ? {
                workspaceSnapshots: [
                  ...workspaces.filter((entry) => entry.cwd !== cwd),
                  {
                    cwd,
                    checkedAt: updatedAt,
                    slashCommands:
                      workspace?.slashCommands ?? workspaceCommands.get(cwd) ?? draft.slashCommands,
                    skills: skills ?? workspace?.skills ?? [],
                    ...(skills ? {} : { slashCommandsPending: true }),
                  },
                ].slice(-MAX_WORKSPACE_SNAPSHOTS),
              }
            : {}),
        },
      } satisfies AntigravityProviderState;
      return [[draft.supportedRuntimeModes, needsUsageRefresh] as const, next] as const;
    });
    yield* rememberRuntimeModes(previousModes, supportedRuntimeModes);
    if (thinkingChanged) {
      yield* persistThinkingLevels();
    }
    if (shouldRefreshUsage) {
      yield* (options.invalidateUsageCache ?? Effect.void).pipe(
        Effect.andThen(managed.refresh),
        Effect.ignoreCause({ log: true }),
        Effect.forkIn(providerScope),
      );
    }
  });

  const onConfigOptionsUpdated = Effect.fn("AntigravityProvider.onConfigOptionsUpdated")(function* (
    configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
    update?: { readonly fromCatalogProbe?: boolean },
  ) {
    if ((yield* SubscriptionRef.get(metadata)).draft.auth.status !== "authenticated") return;
    // Only catalog probes report a model's default level; live sessions carry per-thread overrides.
    const authoritative = update?.fromCatalogProbe === true;
    const thinkingChanged = observeThinkingLevels(configOptions, authoritative);
    const models = buildAntigravityModelsFromSession({ configOptions }, thinkingLevels, {
      defaultModel: defaultModelSlug,
      authoritative,
    });
    yield* SubscriptionRef.updateSome(metadata, (state) => {
      if (state.draft.auth.status !== "authenticated" || Equal.equals(state.draft.models, models)) {
        return Option.none();
      }
      return Option.some({ ...state, draft: { ...state.draft, models } });
    });
    if (thinkingChanged) {
      yield* persistThinkingLevels();
    }
  });

  const onAvailableCommands = Effect.fn("AntigravityProvider.onAvailableCommands")(function* (
    commands: ReadonlyArray<EffectAcpSchema.AvailableCommand>,
    cwd?: string,
  ) {
    if (!settings.enabled) return;
    const slashCommands = nativeCommands(commands);
    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    const skills = cwd ? discoveredSkills.get(cwd) : undefined;
    const applied = yield* SubscriptionRef.modify(metadata, (state) => {
      if (state.draft.auth.status === "unauthenticated") return [false, state] as const;
      return [
        true,
        {
          ...state,
          draft: {
            ...state.draft,
            slashCommands,
            ...(cwd
              ? {
                  workspaceSnapshots: [
                    ...(state.draft.workspaceSnapshots ?? []).filter((entry) => entry.cwd !== cwd),
                    {
                      cwd,
                      checkedAt: updatedAt,
                      slashCommands,
                      skills:
                        skills ??
                        state.draft.workspaceSnapshots?.find((entry) => entry.cwd === cwd)
                          ?.skills ??
                        [],
                      ...(skills ? {} : { slashCommandsPending: true }),
                    },
                  ].slice(-MAX_WORKSPACE_SNAPSHOTS),
                }
              : {}),
          },
        },
      ] as const;
    });
    if (applied) {
      yield* updateSupportsNativeGoals(slashCommands.some((command) => command.name === "goal"));
    }
  });

  const clearAccountMetadata = Effect.fn("AntigravityProvider.clearAccountMetadata")(function* () {
    if (!settings.enabled) return;
    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    const [previousModes, hadMetadataUsage] = yield* SubscriptionRef.modify(metadata, (state) => {
      const { usageLimits: previousUsageLimits, ...draft } = state.draft;
      return [
        [state.draft.supportedRuntimeModes, previousUsageLimits !== undefined] as const,
        {
          authRevision: state.authRevision + 1,
          probePublishId: state.probePublishId,
          draft: {
            ...draft,
            auth: {
              status: "unauthenticated",
              ...(usesCredentials ? options.auth : {}),
            },
            status: "warning",
            message: signInMessage,
            checkedAt: updatedAt,
            models: [],
            slashCommands: [],
            skills: [],
            workspaceSnapshots: [],
            supportedRuntimeModes: RUNTIME_MODES_WITHOUT_AUTO,
            supportsTextGeneration: false,
          },
        } satisfies AntigravityProviderState,
      ] as const;
    });
    yield* rememberRuntimeModes(previousModes, RUNTIME_MODES_WITHOUT_AUTO);
    yield* updateSupportsNativeGoals(false);
    discoveredSkills.clear();
    workspaceCommands.clear();
    const hadThinkingLevels = thinkingLevels.size > 0;
    thinkingLevels.clear();
    if (hadThinkingLevels) {
      yield* persistThinkingLevels();
    }
    defaultModelSlug = undefined;
    yield* options.invalidateUsageCache ?? Effect.void;
    if (
      options.checkUsageLimits !== undefined &&
      (hadMetadataUsage || (yield* managed.getSnapshot).usageLimits !== undefined)
    ) {
      yield* managed.refresh.pipe(Effect.ignoreCause({ log: true }), Effect.forkIn(providerScope));
    }
  });

  const snapshotForCwd = Effect.fn("AntigravityProvider.snapshotForCwd")(function* (
    cwd: string,
    skills?: ServerProvider["skills"],
  ) {
    const snapshot = yield* getSnapshot;
    const workspace = snapshot.workspaceSnapshots?.find((entry) => entry.cwd === cwd);
    if (skills) {
      discoveredSkills.set(cwd, skills);
      if (workspace) workspaceCommands.set(cwd, workspace.slashCommands);
      // The registry keeps the folder it scans. Changing the entry mid-scan would discard the scan.
      yield* SubscriptionRef.updateSome(metadata, (state) =>
        state.draft.workspaceSnapshots?.some((entry) => entry.cwd === cwd)
          ? Option.some({
              ...state,
              draft: {
                ...state.draft,
                workspaceSnapshots: state.draft.workspaceSnapshots.filter(
                  (entry) => entry.cwd !== cwd,
                ),
              },
            })
          : Option.none(),
      );
    }
    const resolvedSkills = skills ?? workspace?.skills ?? discoveredSkills.get(cwd) ?? [];
    const slashCommands = workspace?.slashCommands ?? workspaceCommands.get(cwd);
    return slashCommands
      ? { ...snapshot, slashCommands, skills: resolvedSkills }
      : { ...snapshot, skills: resolvedSkills };
  });

  return {
    snapshot: {
      ...managed,
      getSnapshot,
      refresh: options.invalidateUsageCache
        ? options.invalidateUsageCache.pipe(Effect.andThen(managed.refresh))
        : managed.refresh,
    },
    onSessionStarted,
    onConfigOptionsUpdated,
    onAvailableCommands,
    onSignedOut: clearAccountMetadata(),
    onAuthRequired: clearAccountMetadata(),
    supportsNativeGoals: Effect.sync(() => nativeGoalsSupported),
    snapshotForCwd,
  };
});
