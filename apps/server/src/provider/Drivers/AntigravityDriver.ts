import * as McpProviderSessions from "@zerocode/provider-core/server/McpProviderSessions";
import {
  AntigravitySettings,
  ProviderDriverKind,
  ProviderSetupError,
  RuntimeMode,
  type ServerProviderUsageLimits,
  settingsSecretLiteral,
} from "@zerocode/contracts";
import { writeFileStringAtomically } from "@zerocode/shared/atomicWrite";
import * as HostProcess from "@zerocode/shared/HostProcess";
import { resolveSelfInvocation } from "@zerocode/shared/nodeRuntime";
import {
  NodeRuntimeUnavailableError,
  nodeRuntimeUnavailableMessage,
} from "@zerocode/shared/nodeRuntime";
import { resolveSpawnCommand } from "@zerocode/shared/shell";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as AcpErrors from "effect-acp/errors";

import * as ProviderHost from "@zerocode/provider-core/server/ProviderHost";
import { collectUint8StreamText } from "@zerocode/provider-core/server/collectStreamText";
import { makeUnavailableUsageLimits } from "@zerocode/provider-core/server/usageLimits";
import {
  isAntigravityTextGenerationAvailable,
  makeAntigravityTextGeneration,
} from "../../textGeneration/AntigravityTextGeneration.ts";
import { makeAntigravityAuth, type AntigravityAuth } from "../AntigravityAuth.ts";
import * as AntigravityInstallation from "../AntigravityInstallation.ts";
import { brokenRuntimeError } from "../providerCompatibility.ts";
import * as AntigravityUsage from "./AntigravityUsage.ts";
import { probeAntigravityUsageLimits } from "../antigravityUsageLimits.ts";
import {
  antigravityAuthConfigIssue,
  antigravityAuthLabel,
  antigravityAuthUsesBrowser,
  buildAntigravityAcpSpawnInput,
  isAntigravitySignInRequiredError,
  prepareAntigravityProfile,
  resolveAntigravityInstanceDirectories,
  type AntigravityAuthConfig,
} from "../antigravityAuthSupport.ts";
import {
  antigravitySessionMode,
  makeAntigravityAcpRuntime,
  type AntigravityAcpRuntimeInput,
} from "../acp/AntigravityAcpSupport.ts";
import type * as AcpSessionRuntime from "@zerocode/provider-acp/server/AcpSessionRuntime";
import type { ServerProviderDraft } from "@zerocode/provider-core/server/snapshotProbe";
import {
  removeAntigravitySessionFiles,
  retireAntigravityRuntimeTempDirs,
} from "../acp/AntigravitySessionFiles.ts";
import * as IdAllocator from "@zerocode/provider-core/server/IdAllocator";
import * as ProviderContinuationRequests from "@zerocode/provider-core/server/ProviderContinuationRequests";
import { acpSelectionTransition } from "@zerocode/provider-core/server/selectionTransition";
import type { AntigravityAdapterV2RuntimeInput } from "../../orchestration-v2/Adapters/AntigravityAdapterV2.ts";
import {
  ANTIGRAVITY_PROVIDER_CAPABILITIES,
  makeLazyOrchestrationAdapter,
} from "./lazyOrchestrationAdapter.ts";
import { makeAcpNativeLoggerFactory } from "@zerocode/provider-acp/server/nativeLogging";
import { ProviderDriverError } from "../Errors.ts";
import {
  makeAntigravityProvider,
  type AntigravityThinkingConfig,
  type AntigravityThinkingLevels,
} from "../AntigravityProvider.ts";
import * as ProviderEventLoggers from "@zerocode/provider-core/server/ProviderEventLoggers";
import * as ModelCatalog from "@zerocode/provider-core/server/ModelCatalog";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@zerocode/provider-core/server/driver";
import { mergeProviderInstanceEnvironment } from "@zerocode/provider-core/server/instanceEnvironment";
import { withInstanceIdentity } from "@zerocode/provider-core/server/instanceIdentity";
import { discoverAntigravitySkills, resolveAntigravityUserHome } from "./AntigravitySkills.ts";

const DRIVER = ProviderDriverKind.make("antigravity");
const decodeSettings = Schema.decodeSync(AntigravitySettings);
const isNodeRuntimeUnavailableError = Schema.is(NodeRuntimeUnavailableError);
const isAcpRequestError = Schema.is(AcpErrors.AcpRequestError);
const isProviderSetupError = Schema.is(ProviderSetupError);
const isAcpErrorDetails = Schema.is(Schema.Struct({ details: Schema.String }));
const RememberedThinkingChoice = Schema.Struct({
  value: Schema.String,
  name: Schema.String,
  description: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
const RememberedThinkingGroup = Schema.Struct({
  groupId: Schema.String,
  name: Schema.String,
  options: Schema.Array(RememberedThinkingChoice),
});
const RememberedThinkingConfig = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  description: Schema.optionalKey(Schema.NullOr(Schema.String)),
  category: Schema.optionalKey(Schema.NullOr(Schema.String)),
  type: Schema.Literal("select"),
  currentValue: Schema.String,
  options: Schema.Union([
    Schema.Array(RememberedThinkingChoice),
    Schema.Array(RememberedThinkingGroup),
  ]),
});
type RememberedThinkingConfig = typeof RememberedThinkingConfig.Type;
const RememberedDriverMetadata = Schema.fromJsonString(
  Schema.Struct({
    authMethod: Schema.String,
    modes: Schema.Array(RuntimeMode),
    supportsNativeGoals: Schema.optionalKey(Schema.Boolean),
    thinkingLevels: Schema.optionalKey(
      Schema.Record(Schema.String, Schema.NullOr(RememberedThinkingConfig)),
    ),
  }),
);
const decodeRememberedDriverMetadata = Schema.decodeUnknownOption(RememberedDriverMetadata);
const encodeRememberedDriverMetadata = Schema.encodeSync(RememberedDriverMetadata);
const DEFAULT_REMEMBERED_RUNTIME_MODES: ReadonlyArray<RuntimeMode> = [
  "approval-required",
  "auto-accept-edits",
  "full-access",
];
const REFRESH_FAILED =
  "Could not refresh Antigravity models. The previous model list is unchanged.";
const PYTHON_SOCKS_REQUIRED = "python-socks is required to use a SOCKS proxy";
const USAGE_PROBE_TTL_MS = Duration.toMillis(Duration.minutes(5));

function serializeThinkingConfig(
  config: AntigravityThinkingConfig | null,
): RememberedThinkingConfig | null {
  if (config === null) return null;
  const firstOption = config.options[0];
  const options: RememberedThinkingConfig["options"] =
    firstOption !== undefined && "groupId" in firstOption
      ? config.options.flatMap((entry) =>
          "groupId" in entry
            ? [
                {
                  groupId: entry.groupId,
                  name: entry.name,
                  options: entry.options.map((choice) => ({
                    value: choice.value,
                    name: choice.name,
                    ...(choice.description !== undefined
                      ? { description: choice.description }
                      : {}),
                  })),
                },
              ]
            : [],
        )
      : config.options.flatMap((entry) =>
          "value" in entry
            ? [
                {
                  value: entry.value,
                  name: entry.name,
                  ...(entry.description !== undefined ? { description: entry.description } : {}),
                },
              ]
            : [],
        );
  return {
    id: config.id,
    name: config.name,
    ...(config.description !== undefined ? { description: config.description } : {}),
    ...(config.category !== undefined ? { category: config.category } : {}),
    type: "select",
    currentValue: config.currentValue,
    options,
  };
}

function serializeThinkingLevels(
  levels: AntigravityThinkingLevels,
): Record<string, RememberedThinkingConfig | null> {
  const record: Record<string, RememberedThinkingConfig | null> = {};
  for (const [model, config] of levels) {
    record[model] = serializeThinkingConfig(config);
  }
  return record;
}

function codeLoginFailureDetail(stderr: string): string {
  if (
    /unrecognized arguments.*--login|unknown (?:flag|option).*--login|no such option.*--login/i.test(
      stderr,
    )
  ) {
    return "This Antigravity version does not support Google code sign-in. Update Antigravity and try again.";
  }
  if (stderr.includes(PYTHON_SOCKS_REQUIRED)) {
    return `Antigravity could not finish Google sign-in. Antigravity reported: ${PYTHON_SOCKS_REQUIRED}`;
  }
  if (stderr.includes("SUBSCRIPTION_REQUIRED")) {
    return "Google requires an eligible Antigravity subscription for this account.";
  }
  if (/invalid_grant|invalid (?:authorization )?code/i.test(stderr)) {
    return "Google rejected the sign-in code. Start sign-in again and paste a fresh code.";
  }
  if (/access_denied|denied access|cancelled/i.test(stderr)) {
    return "Google sign-in was not approved. Start sign-in again.";
  }
  return "Antigravity could not finish Google sign-in. Start sign-in again.";
}

// Keep upstream diagnostics in cause; only recognized, fixed text reaches clients.
function refreshFailureDetail(cause: unknown) {
  return isAcpRequestError(cause) &&
    cause.operation === "receive-response" &&
    isAcpErrorDetails(cause.data) &&
    cause.data.details.includes(PYTHON_SOCKS_REQUIRED)
    ? `${REFRESH_FAILED} Antigravity reported: ${PYTHON_SOCKS_REQUIRED}`
    : REFRESH_FAILED;
}

export type AntigravityDriverEnv =
  | AntigravityInstallation.AntigravityInstallation
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner
  | Digest.Digest
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | ModelCatalog.ModelCatalog
  | Path.Path
  | ProviderEventLoggers.ProviderEventLoggers;

export const AntigravityDriver: ProviderDriver<
  AntigravitySettings,
  AntigravityDriverEnv,
  AntigravityUsage.AntigravityUsage
> = {
  driverKind: DRIVER,
  metadata: { displayName: "Antigravity", supportsMultipleInstances: true },
  configSchema: AntigravitySettings,
  defaultConfig: () => decodeSettings({}),
  usage: AntigravityUsage.antigravityUsageReader,
  create: Effect.fn("AntigravityDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const digest = yield* Digest.Digest;
    const random = yield* SecureRandom.SecureRandom;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const host = yield* ProviderHost.ProviderHost;
    const selfInvocation = yield* resolveSelfInvocation();
    const installation = yield* AntigravityInstallation.AntigravityInstallation;
    const loggers = yield* ProviderEventLoggers.ProviderEventLoggers;
    const modelCatalog = yield* ModelCatalog.ModelCatalog;
    const currentCatalog = modelCatalog.current(DRIVER);
    const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
    const makeNativeLogger = yield* makeAcpNativeLoggerFactory();
    const settings = { ...config, enabled } satisfies AntigravitySettings;
    const auth: AntigravityAuthConfig = {
      authMethod: settings.authMethod,
      // The instance registry has already read a referenced key from its secret provider.
      apiKey: settingsSecretLiteral(settings.apiKey),
      gcpProject: settings.gcpProject,
      gcpLocation: settings.gcpLocation,
    };
    const authConfigIssue = antigravityAuthConfigIssue(auth);
    const processEnvironment = yield* mergeProviderInstanceEnvironment(environment);
    const platform = yield* HostProcess.Platform;
    const userHome = resolveAntigravityUserHome(
      platform,
      processEnvironment,
      yield* HostProcess.HomeDirectory,
    );
    const directories = yield* resolveAntigravityInstanceDirectories(
      host.paths.stateDir,
      instanceId,
    ).pipe(
      Effect.provideService(Digest.Digest, digest),
      Effect.provideService(Path.Path, path),
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER,
            instanceId,
            detail: "Could not resolve the Antigravity profile directory.",
            cause,
          }),
      ),
    );
    const profileDirectory = directories.profile;
    // Only a session reports Auto mode, /goal support, and per-model thinking levels; keep them across restarts.
    const runtimeModesPath = path.join(profileDirectory, "zerocode-runtime-modes.json");
    const rememberedMetadata = yield* fileSystem.readFileString(runtimeModesPath).pipe(
      Effect.map((contents) =>
        decodeRememberedDriverMetadata(contents).pipe(
          Option.filter((saved) => saved.authMethod === auth.authMethod),
          Option.getOrUndefined,
        ),
      ),
      Effect.orElseSucceed(() => undefined),
    );
    const rememberedRuntimeModes = rememberedMetadata?.modes;
    const rememberedSupportsNativeGoals = rememberedMetadata?.supportsNativeGoals;
    const rememberedThinkingLevels: AntigravityThinkingLevels | undefined =
      rememberedMetadata?.thinkingLevels !== undefined
        ? new Map(Object.entries(rememberedMetadata.thinkingLevels))
        : undefined;
    const persistedMetadataRef = yield* Ref.make({
      modes: rememberedRuntimeModes ?? DEFAULT_REMEMBERED_RUNTIME_MODES,
      supportsNativeGoals: rememberedSupportsNativeGoals ?? false,
      thinkingLevels: rememberedMetadata?.thinkingLevels ?? {},
    });
    const persistMetadataLock = yield* Semaphore.make(1);
    const persistDriverMetadata = (
      patch: Partial<{
        readonly modes: ReadonlyArray<RuntimeMode>;
        readonly supportsNativeGoals: boolean;
        readonly thinkingLevels: Record<string, RememberedThinkingConfig | null>;
      }>,
    ) =>
      persistMetadataLock.withPermits(1)(
        Ref.updateAndGet(persistedMetadataRef, (current) => ({ ...current, ...patch })).pipe(
          Effect.flatMap((next) =>
            writeFileStringAtomically({
              filePath: runtimeModesPath,
              contents: encodeRememberedDriverMetadata({
                authMethod: auth.authMethod,
                modes: next.modes,
                supportsNativeGoals: next.supportsNativeGoals,
                ...(Object.keys(next.thinkingLevels).length > 0
                  ? { thinkingLevels: next.thinkingLevels }
                  : {}),
              }),
            }).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
              Effect.catch(() =>
                Effect.logWarning("Could not save Antigravity provider metadata."),
              ),
            ),
          ),
        ),
      );
    for (const directory of [
      directories.runtimeTemp,
      path.join(profileDirectory, "antigravity-acp", "tmp"),
    ]) {
      const removeRetired = yield* retireAntigravityRuntimeTempDirs(directory).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );
      yield* Effect.forkScoped(removeRetired);
    }
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: DRIVER,
      instanceId,
    });
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: DRIVER,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const classifyModels = (draft: ServerProviderDraft) =>
      currentCatalog.pipe(
        Effect.map((catalog) => stampIdentity(ModelCatalog.applyModelCatalog(draft, catalog))),
      );

    const prepareSpawn = Effect.fn("AntigravityDriver.prepareSpawn")(function* (
      cwd: string,
      baseEnv: NodeJS.ProcessEnv,
      options?: {
        readonly profileDirectory?: string;
        readonly includeUserConfig?: boolean;
      },
    ): Effect.fn.Return<
      {
        readonly executable: AntigravityInstallation.AntigravityExecutable;
        readonly spawn: AcpSessionRuntime.AcpSpawnInput;
      },
      AcpErrors.AcpError | ProviderSetupError,
      Scope.Scope
    > {
      if (authConfigIssue !== null) {
        return yield* new ProviderSetupError({
          instanceId,
          operation: "configure",
          detail: authConfigIssue,
        });
      }
      const executable = yield* installation.acquire(settings.binaryPath, processEnvironment).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderSetupError({
              instanceId,
              operation: "resolve",
              detail: cause.detail,
              cause,
            }),
        ),
      );
      const advisory = executable.version
        ? yield* installation.compatibility(executable.version)
        : undefined;
      const refused =
        executable.version &&
        brokenRuntimeError({
          instanceId,
          name: "Antigravity",
          version: executable.version,
          advisory,
          action:
            executable.source === "managed"
              ? "Update it in Antigravity setup"
              : `Update the Antigravity executable at ${executable.executablePath}`,
        });
      if (refused) {
        return yield* refused;
      }
      const profile = yield* prepareAntigravityProfile({
        profileDirectory: options?.profileDirectory ?? profileDirectory,
        baseEnv: processEnvironment,
        auth,
        userHome,
        tempDirectory: directories.runtimeTemp,
        ...(options?.includeUserConfig === false ? { includeUserConfig: false } : {}),
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.mapError((cause) =>
          isNodeRuntimeUnavailableError(cause.cause)
            ? new ProviderSetupError({
                instanceId,
                operation: "start",
                detail: nodeRuntimeUnavailableMessage("Antigravity sign-in"),
                cause,
              })
            : cause,
        ),
      );
      // Use one directory per process; shared cleanup could delete files another session still reads.
      // Remove after the child dies, best-effort on Windows where handles may outlive the kill;
      // the next driver start sweeps leftovers.
      const runtimeTempDirectory = yield* Effect.acquireRelease(
        fileSystem.makeTempDirectory({ directory: profile.tempDirectory, prefix: "run-" }).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderSetupError({
                instanceId,
                operation: "start",
                detail: "Could not create an Antigravity runtime temp directory.",
                cause,
              }),
          ),
        ),
        (directory) =>
          fileSystem
            .remove(directory, { recursive: true, force: true })
            .pipe(
              Effect.catch(() =>
                Effect.logWarning("Could not remove an Antigravity runtime temp directory."),
              ),
            ),
      );
      return {
        executable,
        spawn: buildAntigravityAcpSpawnInput({
          installation: executable,
          profile,
          cwd,
          baseEnv,
          auth,
          runtimeTempDirectory,
        }),
      };
    });

    const makeRuntime = Effect.fn("AntigravityDriver.makeRuntime")(function* (
      input: AntigravityAdapterV2RuntimeInput & {
        readonly profileDirectory?: string;
        readonly includeUserConfig?: boolean;
      },
    ): Effect.fn.Return<
      AcpSessionRuntime.AcpSessionRuntime["Service"],
      AcpErrors.AcpError | ProviderSetupError,
      Scope.Scope
    > {
      // `buildAntigravityAcpSpawnInput` sets `extendEnv: false`, so thread variables only reach the
      // agent's shell through `baseEnv`.
      const {
        processEnvironment: threadEnvironment,
        profileDirectory: runtimeProfileDirectory,
        includeUserConfig,
        ...runtimeInput
      } = input;
      const { executable, spawn } = yield* prepareSpawn(
        runtimeInput.cwd,
        threadEnvironment === undefined
          ? processEnvironment
          : { ...processEnvironment, ...threadEnvironment },
        {
          ...(runtimeProfileDirectory !== undefined
            ? { profileDirectory: runtimeProfileDirectory }
            : {}),
          ...(includeUserConfig !== undefined ? { includeUserConfig } : {}),
        },
      );
      const runtime = yield* makeAntigravityAcpRuntime({
        ...runtimeInput,
        runtimeVersion: executable.version,
        authMethod: auth.authMethod,
        childProcessSpawner: spawner,
        spawn,
      }).pipe(Effect.provideService(SecureRandom.SecureRandom, random));
      // A custom or PATH executable has no version until it answers initialize.
      const startCompatible = Effect.fn("AntigravityDriver.startCompatible")(function* () {
        const version = (yield* runtime.initialize()).agentInfo?.version;
        const advisory = version ? yield* installation.compatibility(version) : undefined;
        const refused =
          version &&
          brokenRuntimeError({
            instanceId,
            name: "Antigravity",
            version,
            advisory,
            action:
              executable.source === "managed"
                ? "Update it in Antigravity setup"
                : `Update the Antigravity executable at ${executable.executablePath}`,
          });
        if (refused) {
          return yield* new AcpErrors.AcpTransportError({ detail: refused.detail, cause: refused });
        }
        return yield* runtime.start();
      });
      return {
        ...runtime,
        setMode: (modeId: string) =>
          runtime.getModeState.pipe(
            Effect.flatMap((modeState) =>
              runtime.setMode(antigravitySessionMode(modeId, modeState)),
            ),
          ),
        start: () =>
          startCompatible().pipe(
            Effect.tapError((cause): Effect.Effect<void> =>
              runtimeInput.onAuthorizationUrl === undefined &&
              isAntigravitySignInRequiredError(cause)
                ? provider.onAuthRequired
                : Effect.void,
            ),
          ),
      };
    });

    const makeDisposableRuntime = Effect.fn("AntigravityDriver.makeDisposableRuntime")(function* (
      input: Pick<AntigravityAcpRuntimeInput, "onAuthorizationUrl">,
    ) {
      const cwd = yield* fileSystem
        .makeTempDirectoryScoped({ prefix: "zerocode-antigravity-setup-" })
        .pipe(
          Effect.mapError(
            () =>
              new ProviderSetupError({
                instanceId,
                operation: "start",
                detail: "Could not create an Antigravity setup workspace.",
              }),
          ),
        );
      let sessionId: string | undefined;
      yield* Effect.addFinalizer(() =>
        removeAntigravitySessionFiles({
          profileDirectory,
          sessionId,
          cwd,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        ),
      );
      const runtime = yield* makeRuntime({
        cwd,
        mcpServers: [],
        ...(input.onAuthorizationUrl ? { onAuthorizationUrl: input.onAuthorizationUrl } : {}),
      });
      return {
        ...runtime,
        start: () =>
          runtime.start().pipe(
            Effect.tap((started) =>
              Effect.sync(() => {
                sessionId = started.sessionId;
              }),
            ),
          ),
      };
    });

    // The agy CLI ignores ZeroCode's browser helper during ACP `authenticate`, so Google sign-in runs its
    // remote-friendly `--login`, which stores the sign-in where the ACP process reads it.
    const codeLogin = Effect.fn("AntigravityDriver.codeLogin")(function* (input: {
      readonly onAuthorizationUrl: (url: string) => Effect.Effect<void, AcpErrors.AcpError>;
    }) {
      if (auth.authMethod !== "oauth-personal") return undefined;
      const cwd = yield* fileSystem
        .makeTempDirectoryScoped({ prefix: "zerocode-antigravity-login-" })
        .pipe(
          Effect.mapError(
            () =>
              new ProviderSetupError({
                instanceId,
                operation: "start",
                detail: "Could not create an Antigravity setup workspace.",
              }),
          ),
        );
      const { spawn } = yield* prepareSpawn(cwd, processEnvironment);
      const failed = (detail: string, cause?: unknown) =>
        new ProviderSetupError({ instanceId, operation: "start", detail, cause });
      // Without a display it prints the link only, instead of opening a browser on this machine.
      const { DISPLAY: _display, WAYLAND_DISPLAY: _wayland, ...env } = spawn.env ?? {};
      const resolved = yield* resolveSpawnCommand(spawn.command, [...spawn.args, "--login"], {
        env,
        extendEnv: false,
      });
      const child = yield* spawner
        .spawn(
          ChildProcess.make(resolved.command, resolved.args, {
            cwd,
            env,
            extendEnv: false,
            shell: resolved.shell,
          }),
        )
        .pipe(Effect.mapError((cause) => failed("Could not start Antigravity sign-in.", cause)));
      const code = yield* Deferred.make<string>();
      yield* Stream.fromEffect(Deferred.await(code)).pipe(
        Stream.map((response) => `${response}\n`),
        Stream.encodeText,
        Stream.run(child.stdin),
        Effect.ignore,
        Effect.forkScoped,
      );
      const output = yield* child.stdout.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.map((line) => line.trim()),
        Stream.runForEach((line) =>
          line.startsWith("https://accounts.google.com/")
            ? input.onAuthorizationUrl(line)
            : Effect.void,
        ),
        Effect.forkScoped,
      );
      const stderrFiber = yield* collectUint8StreamText({
        stream: child.stderr,
        maxBytes: 16_384,
      }).pipe(
        Effect.orElseSucceed(() => ({ text: "", bytes: 0, truncated: false })),
        Effect.forkScoped,
      );
      return {
        submit: (response: string) => Deferred.succeed(code, response).pipe(Effect.asVoid),
        completed: Effect.gen(function* () {
          // Stdout closes when the process exits, or this fails first on an unusable link.
          yield* Fiber.join(output).pipe(
            Effect.mapError((cause) =>
              failed("Antigravity returned an invalid Google sign-in link.", cause),
            ),
          );
          const exitCode = yield* child.exitCode.pipe(
            Effect.mapError((cause) => failed("Antigravity sign-in stopped unexpectedly.", cause)),
          );
          const stderr = yield* Fiber.join(stderrFiber);
          if (Number(exitCode) !== 0) {
            return yield* failed(codeLoginFailureDetail(stderr.text), {
              exitCode: Number(exitCode),
              ...(stderr.text ? { stderr: stderr.text } : {}),
            });
          }
        }),
      };
    });

    const publishCatalog = Effect.fn("AntigravityDriver.publishCatalog")(function* (
      started: AcpSessionRuntime.AcpSessionRuntimeStartResult,
      runtime: Pick<
        AcpSessionRuntime.AcpSessionRuntime["Service"],
        "getEvents" | "drainEvents" | "setModel"
      >,
    ) {
      yield* provider.onSessionStarted(started);
      yield* authFlow.onSignedInElsewhere;
      yield* Stream.runForEach(runtime.getEvents(), (event) => {
        if (event._tag === "EventStreamBarrier") {
          return Deferred.succeed(event.acknowledge, undefined).pipe(Effect.asVoid);
        }
        if (event._tag === "ConfigOptionsUpdated") {
          return provider.onConfigOptionsUpdated(event.configOptions, { fromCatalogProbe: true });
        }
        return event._tag === "AvailableCommandsUpdated"
          ? provider.onAvailableCommands(event.availableCommands)
          : Effect.void;
      }).pipe(Effect.forkScoped);
      // Thinking levels differ per model and are reported only for the selected one; probe every
      // catalog model even when the session's initial model advertises no thought_level.
      const configOptions = started.sessionSetupResult.configOptions ?? [];
      const modelOption = configOptions.find(
        (option) => option.id === "model" || option.category === "model",
      );
      const current = modelOption?.type === "select" ? modelOption.currentValue : undefined;
      const seen = new Set<string>();
      const otherModels =
        modelOption?.type === "select"
          ? modelOption.options
              .flatMap((entry) => ("value" in entry ? [entry] : entry.options))
              .filter((model) => {
                if (model.value === current || seen.has(model.value)) return false;
                seen.add(model.value);
                return true;
              })
          : [];
      if (typeof current === "string" && otherModels.length > 0) {
        for (const model of [...otherModels, { value: current }]) {
          yield* runtime.setModel(model.value).pipe(Effect.ignore);
        }
      }
      yield* runtime.drainEvents;
    }, Effect.scoped);

    const authFlow: AntigravityAuth = yield* makeAntigravityAuth({
      instanceId,
      makeRuntime: makeDisposableRuntime,
      onAuthenticated: publishCatalog,
      onSignedOut: Effect.suspend(() => provider.onSignedOut),
      usesBrowser: antigravityAuthUsesBrowser(auth.authMethod),
      codeLogin,
    });

    // The probe must not spawn. The agent is a PyInstaller one-file bundle
    // that unpacks about 1 GB per launch, and the health check runs every
    // minute.
    const probe = Effect.gen(function* () {
      yield* modelCatalog.refreshInBackground;
      if (authConfigIssue !== null) {
        return yield* new ProviderSetupError({
          instanceId,
          operation: "configure",
          detail: authConfigIssue,
        });
      }
      const executable = yield* installation.resolve(settings.binaryPath, processEnvironment).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderSetupError({
              instanceId,
              operation: "resolve",
              detail: cause.detail,
              cause,
            }),
        ),
      );
      return {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, audio: true, embeddedContext: true },
          sessionCapabilities: { list: {}, resume: {} },
        },
        authMethods: [{ id: auth.authMethod, name: antigravityAuthLabel(auth.authMethod) }],
        agentInfo: {
          name: "antigravity-acp",
          title: "Google Antigravity",
          version: executable.version ?? "unknown",
        },
      };
    });

    const usageCacheRef = yield* Ref.make<{
      readonly generation: number;
      readonly entry:
        | { readonly limits: ServerProviderUsageLimits; readonly expiresAtMillis: number }
        | undefined;
    }>({ generation: 0, entry: undefined });
    const usageProbeSemaphore = yield* Semaphore.make(1);

    const invalidateUsageCache = Ref.update(usageCacheRef, (state) => ({
      generation: state.generation + 1,
      entry: undefined,
    }));

    const checkUsageLimits = Effect.gen(function* () {
      if (!settings.enabled) {
        const checkedAt = DateTime.formatIso(yield* DateTime.now);
        return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
      }
      const now = yield* Clock.currentTimeMillis;
      const cached = yield* Ref.get(usageCacheRef);
      if (cached.entry !== undefined && now < cached.entry.expiresAtMillis) {
        return cached.entry.limits;
      }
      return yield* usageProbeSemaphore.withPermits(1)(
        Effect.gen(function* () {
          const currentNow = yield* Clock.currentTimeMillis;
          const before = yield* Ref.get(usageCacheRef);
          if (before.entry !== undefined && currentNow < before.entry.expiresAtMillis) {
            return before.entry.limits;
          }
          const probeExit = yield* Effect.uninterruptibleMask((restore) =>
            restore(
              Effect.scoped(
                Effect.gen(function* () {
                  const probeScope = yield* Scope.make();
                  yield* Effect.addFinalizer((exit) => Scope.close(probeScope, exit));
                  return yield* authFlow
                    .withProcess(
                      Scope.close(probeScope, Exit.void),
                      probeAntigravityUsageLimits({
                        profileDirectory,
                        tempDirectory: directories.runtimeTemp,
                        resolveExecutable: installation
                          .acquire(settings.binaryPath, processEnvironment)
                          .pipe(Effect.orElseSucceed(() => undefined)),
                        baseEnv: processEnvironment,
                        authMethod: auth.authMethod,
                      }),
                    )
                    .pipe(
                      Effect.provideService(Scope.Scope, probeScope),
                      Effect.provideService(FileSystem.FileSystem, fileSystem),
                      Effect.provideService(Path.Path, path),
                      Effect.provideService(Digest.Digest, digest),
                      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                    );
                }),
              ),
            ).pipe(Effect.exit),
          );
          if (Exit.isFailure(probeExit)) {
            return undefined;
          }
          const limits = probeExit.value;
          // Skip caching missing-token checks so sign-in updates immediately without waiting for TTL.
          if (limits.unavailable?.reason !== "unsupported") {
            const completedAt = yield* Clock.currentTimeMillis;
            yield* Ref.update(usageCacheRef, (state) =>
              state.generation === before.generation
                ? {
                    generation: state.generation,
                    entry: { limits, expiresAtMillis: completedAt + USAGE_PROBE_TTL_MS },
                  }
                : state,
            );
          }
          return limits;
        }),
      );
    });

    const provider = yield* makeAntigravityProvider(settings, {
      environment: processEnvironment,
      stampIdentity: classifyModels,
      probe,
      checkUsageLimits,
      invalidateUsageCache,
      auth: { type: auth.authMethod, label: antigravityAuthLabel(auth.authMethod) },
      ...(rememberedRuntimeModes ? { rememberedRuntimeModes } : {}),
      rememberRuntimeModes: (modes) => persistDriverMetadata({ modes }),
      ...(rememberedSupportsNativeGoals !== undefined ? { rememberedSupportsNativeGoals } : {}),
      rememberSupportsNativeGoals: (supportsNativeGoals) =>
        persistDriverMetadata({ supportsNativeGoals }),
      ...(rememberedThinkingLevels !== undefined ? { rememberedThinkingLevels } : {}),
      rememberThinkingLevels: (levels) =>
        persistDriverMetadata({ thinkingLevels: serializeThinkingLevels(levels) }),
      supportsTextGeneration: isAntigravityTextGenerationAvailable(profileDirectory).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.orElseSucceed(() => false),
      ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER,
            instanceId,
            detail: "Could not prepare the Antigravity provider status.",
            cause,
          }),
      ),
    );
    const defaultModel = currentCatalog.pipe(Effect.map((catalog) => catalog?.defaultChatModel));
    const supportsNativeGoals = provider.supportsNativeGoals;
    const orchestrationAdapter = yield* makeLazyOrchestrationAdapter({
      instanceId,
      driver: DRIVER,
      checksVersionAtHandshake: true,
      getCapabilities: Effect.fn("AcpAdapter.getCapabilities")(function* () {
        return {
          ...ANTIGRAVITY_PROVIDER_CAPABILITIES,
          turns: {
            ...ANTIGRAVITY_PROVIDER_CAPABILITIES.turns,
            supportsNativeGoals: yield* supportsNativeGoals,
          },
        };
      }),
      planSelectionTransition: Effect.fn("AcpAdapter.planSelectionTransition")((input) =>
        Effect.succeed(acpSelectionTransition(input)),
      ),
      load: () =>
        Effect.promise(
          () => import("../../orchestration-v2/Adapters/AntigravityAdapterV2.ts"),
        ).pipe(
          Effect.flatMap(({ makeAntigravityAdapterV2 }) =>
            makeAntigravityAdapterV2({
              instanceId,
              selfInvocation,
              makeRuntime,
              withProcess: authFlow.withProcess,
              defaultModel,
              supportsNativeGoals,
              profileDirectory,
              onSessionStarted: (started, cwd, session) =>
                provider
                  .onSessionStarted(started, cwd, session)
                  .pipe(Effect.andThen(authFlow.onSignedInElsewhere)),
              onSessionEvent: (event, cwd) => {
                if (event._tag === "ConfigOptionsUpdated") {
                  return provider.onConfigOptionsUpdated(event.configOptions);
                }
                return event._tag === "AvailableCommandsUpdated"
                  ? provider.onAvailableCommands(event.availableCommands, cwd)
                  : Effect.void;
              },
              continuationRequests,
              nativeLogging: (threadId) =>
                makeNativeLogger({
                  nativeEventLogger: loggers.native,
                  provider: DRIVER,
                  threadId,
                }),
            }),
          ),
        ),
    });
    const textGeneration = yield* makeAntigravityTextGeneration({
      profileDirectory,
      defaultModel,
      resolveAttachmentPath: host.resolveAttachmentPath,
      withProcess: authFlow.withProcess,
      makeRuntime: (cwd, isolatedProfileDirectory) =>
        makeRuntime({
          cwd,
          mcpServers: [],
          profileDirectory: isolatedProfileDirectory,
          includeUserConfig: false,
        }),
    });

    const refreshModels = Effect.fn("AntigravityDriver.refreshModels")(
      function* () {
        const processScope = yield* Scope.make();
        yield* Effect.addFinalizer((exit) => Scope.close(processScope, exit));
        yield* authFlow
          .withProcess(
            Scope.close(processScope, Exit.void),
            Effect.gen(function* () {
              const runtime = yield* makeDisposableRuntime({});
              const started = yield* runtime.start();
              yield* publishCatalog(started, runtime);
            }),
          )
          .pipe(Effect.provideService(Scope.Scope, processScope));
      },
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: platform === "win32" ? "150 seconds" : "90 seconds",
        orElse: () =>
          Effect.fail(
            new ProviderDriverError({
              driver: DRIVER,
              instanceId,
              detail: "Antigravity model refresh timed out. Try again or check Google sign-in.",
            }),
          ),
      }),
      Effect.tapError((cause) =>
        isAntigravitySignInRequiredError(cause) ? provider.onAuthRequired : Effect.void,
      ),
      Effect.mapError((cause) =>
        cause._tag === "ProviderDriverError"
          ? cause
          : new ProviderDriverError({
              driver: DRIVER,
              instanceId,
              detail: isAntigravitySignInRequiredError(cause)
                ? "Sign in to Antigravity in provider settings before refreshing models."
                : cause._tag === "ProviderSetupError" &&
                    (cause.operation === "configure" ||
                      cause.operation === "resolve" ||
                      cause.operation === "start" ||
                      cause.operation === "runtime")
                  ? cause.detail
                  : cause._tag === "AcpTransportError" &&
                      isProviderSetupError(cause.cause) &&
                      cause.cause.operation === "runtime"
                    ? cause.cause.detail
                    : refreshFailureDetail(cause),
              cause,
            }),
      ),
    );

    return {
      instanceId,
      driverKind: DRIVER,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot: provider.snapshot,
      invalidateCaches: invalidateUsageCache,
      snapshotForCwd: (cwd) =>
        !enabled
          ? provider.snapshot.getSnapshot
          : discoverAntigravitySkills({ cwd, userHome, profileDirectory }).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
              Effect.flatMap((skills) => provider.snapshotForCwd(cwd, skills)),
              Effect.mapError(
                (cause) =>
                  new ProviderDriverError({
                    driver: DRIVER,
                    instanceId,
                    detail: "Could not read Antigravity workspace skills.",
                    cause,
                  }),
              ),
            ),
      orchestrationAdapter,
      textGeneration,
      auth: authFlow.controller,
      refreshModels,
    } satisfies ProviderInstance;
  }),
};
