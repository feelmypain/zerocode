import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
  type AntigravitySettings,
  type ServerProvider,
} from "@zerocode/contracts";
import * as HostProcess from "@zerocode/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as AntigravityInstallation from "../AntigravityInstallation.ts";
import {
  ANTIGRAVITY_AUTH_STDOUT_PREFIX,
  resolveAntigravityInstanceDirectories,
} from "../antigravityAuthSupport.ts";
import * as ProviderEventLoggers from "@zerocode/provider-core/server/ProviderEventLoggers";
import * as McpProviderSessions from "@zerocode/provider-core/server/McpProviderSessions";
import * as ModelManifest from "../ModelManifest.ts";
import * as IdAllocator from "@zerocode/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@zerocode/provider-core/server/ProviderAdapter";
import { knownProviderFailureMessage } from "@zerocode/provider-core/server/failure";
import { resolveProviderCompatibility } from "../providerCompatibility.ts";
import { AntigravityDriver } from "./AntigravityDriver.ts";
import * as ProviderHostLive from "../ProviderHostLive.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";

const hostPlatform = HostProcess.Platform.defaultValue();
const windowsHost = hostPlatform === "win32";
const decodeRequest = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      method: Schema.optional(Schema.String),
      params: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    }),
  ),
);
const blockedCredentialKeys = new Set([
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_GENAI_USE_VERTEXAI",
]);

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

const makeHarness = Effect.fn("makeAntigravityDriverHarness")(function* (
  options: {
    readonly config?: Partial<AntigravitySettings>;
    readonly enabled?: boolean;
    /** Extra instance variables, such as ones a parent ZeroCode turn already exported. */
    readonly environment?: ReadonlyArray<{ readonly name: string; readonly value: string }>;
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const nodePath = yield* HostProcess.ExecutablePath;
  const baseEnv = yield* HostProcess.Environment;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "zerocode-antigravity-driver-" });
  const instanceId = ProviderInstanceId.make(path.basename(root));
  const mockAgentPath = yield* path.fromFileUrl(
    new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
  );
  const requestLog = path.join(root, "requests.jsonl");
  const directories = yield* resolveAntigravityInstanceDirectories(config.stateDir, instanceId);
  const profileDirectory = directories.profile;
  const instancePath = `${path.join(root, "instance-bin")}:${baseEnv.PATH ?? ""}`;

  const agentExecutables = new Set<string>();
  const makeExecutable = Effect.fn("AntigravityDriverTest.makeExecutable")(function* (
    name: string,
    options: {
      readonly loginRequired?: boolean;
      /** `data` of the agent's "Internal error" response to `session/new`. */
      readonly newSessionErrorData?: unknown;
      readonly initialMode?: string;
      readonly agentVersion?: string;
    } = {},
  ) {
    const directory = path.join(root, name);
    const executablePath = path.join(directory, "agy");
    yield* fs.makeDirectory(directory, { recursive: true });
    const authorizationUrl =
      "https://accounts.google.com/o/oauth2/v2/auth?response_type=code&redirect_uri=http%3A%2F%2F127.0.0.1%3A51234%2F&state=fixture-state";
    yield* fs.writeFileString(
      executablePath,
      [
        "#!/bin/sh",
        ...(options.loginRequired
          ? [`printf '%s\\n' ${shellQuote(ANTIGRAVITY_AUTH_STDOUT_PREFIX + authorizationUrl)}`]
          : []),
        ...(options.newSessionErrorData === undefined
          ? []
          : [
              `export ZEROCODE_ACP_NEW_SESSION_ERROR_DATA=${shellQuote(JSON.stringify(options.newSessionErrorData))}`,
            ]),
        ...(options.initialMode === undefined
          ? []
          : [`export ZEROCODE_ACP_INITIAL_MODE=${shellQuote(options.initialMode)}`]),
        `export ZEROCODE_ACP_AGENT_VERSION=${shellQuote(options.agentVersion ?? "1.5.12")}`,
        `exec ${shellQuote(nodePath)} ${shellQuote(mockAgentPath)} "$@"`,
        "",
      ].join("\n"),
    );
    yield* fs.chmod(executablePath, 0o755);
    agentExecutables.add(executablePath);
    return {
      executablePath,
      source: "managed",
      version: name,
      managedVersionDirectory: directory,
    } satisfies AntigravityInstallation.AntigravityExecutable;
  });

  const first = yield* makeExecutable("runtime 'one");
  const second = yield* makeExecutable("runtime two");
  const signedOut = yield* makeExecutable("runtime signed-out", { loginRequired: true });
  const controls: {
    selected: AntigravityInstallation.AntigravityExecutable;
    failResolution: boolean;
    beforeAcquire: Effect.Effect<void>;
  } = { selected: first, failResolution: false, beforeAcquire: Effect.void };
  const acquisitions: Array<{ binaryPath: string | undefined; path: string | undefined }> = [];
  const releases: Array<string | null> = [];
  const launches: Array<{
    command: string;
    args: ReadonlyArray<string>;
    cwd: string | undefined;
    extendEnv: boolean | undefined;
    environment: Record<string, string | undefined>;
    profileDirectory: string | undefined;
    forceFileStorage: string | undefined;
    credentialKeys: ReadonlyArray<string>;
    geminiApiKey: string | undefined;
    tempDirectory: string | undefined;
    handle: ChildProcessSpawner.ChildProcessHandle;
  }> = [];

  const layerInstallation = Layer.mock(AntigravityInstallation.AntigravityInstallation)({
    managedDirectory: root,
    compatibility: (version) =>
      Effect.succeed(
        resolveProviderCompatibility(
          ModelManifest.BUNDLED_MODEL_MANIFEST.compatibility,
          ProviderDriverKind.make("antigravity"),
          version,
        ),
      ),
    resolve: () =>
      Effect.gen(function* () {
        if (controls.failResolution) {
          return yield* new AntigravityInstallation.AntigravityInstallationError({
            operation: "resolve",
            detail: "Fixture resolution failed.",
          });
        }
        return controls.selected;
      }),
    acquire: (binaryPath, environment) =>
      Effect.gen(function* () {
        acquisitions.push({ binaryPath, path: environment?.PATH });
        yield* controls.beforeAcquire;
        if (controls.failResolution) {
          return yield* new AntigravityInstallation.AntigravityInstallationError({
            operation: "resolve",
            detail: "Fixture resolution failed.",
          });
        }
        const selected = controls.selected;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            releases.push(selected.version);
          }),
        );
        return selected;
      }),
  });
  const observedSpawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (command._tag !== "StandardCommand")
        return yield* Effect.die("Unexpected process pipeline.");
      const handle = yield* spawner.spawn(command);
      const environment = command.options.env ?? {};
      const env = (name: string) => {
        const value = environment[name];
        return Redacted.isRedacted(value) ? Redacted.value(value) : value;
      };
      launches.push({
        command: command.command,
        args: command.args.map(String),
        cwd: command.options.cwd,
        extendEnv: command.options.extendEnv,
        environment: Object.fromEntries(Object.keys(environment).map((name) => [name, env(name)])),
        profileDirectory: env("GEMINI_HOME"),
        forceFileStorage: env("AGY_ACP_FORCE_FILE_STORAGE"),
        credentialKeys: Object.keys(environment).filter((key) =>
          blockedCredentialKeys.has(key.toUpperCase()),
        ),
        geminiApiKey: env("GEMINI_API_KEY"),
        tempDirectory: agentExecutables.has(command.command) ? env("TMPDIR") : undefined,
        handle,
      });
      return handle;
    }),
  );
  const instance = yield* AntigravityDriver.create({
    instanceId,
    displayName: "Google test account",
    enabled: options.enabled ?? true,
    config: { ...AntigravityDriver.defaultConfig(), ...options.config },
    environment: [
      { name: "PATH", value: instancePath },
      { name: "ZEROCODE_ACP_ANTIGRAVITY", value: "1" },
      { name: "ZEROCODE_ACP_REQUEST_LOG_PATH", value: requestLog },
      { name: "GEMINI_API_KEY", value: "must-not-be-used" },
      { name: "google_api_key", value: "must-not-be-used" },
      { name: "GOOGLE_APPLICATION_CREDENTIALS", value: "/must-not-be-used.json" },
      { name: "GOOGLE_GENAI_USE_VERTEXAI", value: "true" },
      { name: "GEMINI_HOME", value: "/must-not-be-used" },
      { name: "BROWSER", value: "must-not-run" },
      ...(options.environment ?? []),
    ].map((variable) => ({ ...variable, sensitive: false })),
  }).pipe(
    Effect.provide(layerInstallation),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, observedSpawner),
  );
  const refresh = instance.refreshModels;
  if (!refresh) return yield* Effect.die("Antigravity does not expose model refresh.");
  const readRequests = Effect.gen(function* () {
    if (!(yield* fs.exists(requestLog))) return [];
    const text = yield* fs.readFileString(requestLog);
    return yield* Effect.forEach(text.split(/\r?\n/u).filter(Boolean), (line) =>
      decodeRequest(line),
    );
  });
  const assertClosed = Effect.gen(function* () {
    for (const launch of launches) {
      yield* launch.handle.exitCode.pipe(Effect.ignore);
      expect(yield* launch.handle.isRunning).toBe(false);
      if (launch.cwd) expect(yield* fs.exists(launch.cwd)).toBe(false);
      if (launch.tempDirectory) expect(yield* fs.exists(launch.tempDirectory)).toBe(false);
    }
  });
  return {
    instance,
    refresh,
    makeExecutable,
    fs,
    path,
    profileDirectory,
    directories,
    instancePath,
    first,
    second,
    signedOut,
    controls,
    acquisitions,
    releases,
    launches,
    readRequests,
    assertClosed,
  };
});

const layerDeps = ServerConfig.layerTest(process.cwd(), {
  prefix: "zerocode-antigravity-driver-config-",
}).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(
    Layer.mock(BackgroundPolicy.BackgroundPolicy)({
      shouldRunScopeWork: () => Effect.succeed(false),
    }),
  ),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
  Layer.provideMerge(ModelManifest.layerTest),
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(McpProviderSessions.layer),
);
const layerTest = ProviderHostLive.layer.pipe(
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(layerDeps),
);

it.layer(layerTest)("AntigravityDriver", (it) => {
  it.effect.skipIf(windowsHost)(
    "refreshes the selected executable and limits form capabilities to chat",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.refresh();
        const snapshot = yield* h.instance.snapshot.getSnapshot;
        expect(snapshot.status).toBe("ready");
        expect(snapshot.auth.status).toBe("authenticated");
        expect(snapshot.models.map((model) => model.slug)).toEqual([
          "gemini-test-low",
          "gemini-test-high",
        ]);
        expect(snapshot.models[0]?.aliases).toContain(ANTIGRAVITY_DEFAULT_MODEL);
        expect(snapshot.models.every((model) => model.isLegacy !== true)).toBe(true);
        expect(snapshot.slashCommands.map((command) => command.name)).toEqual(["plan", "logout"]);
        expect(snapshot.supportsTextGeneration).toBe(true);
        h.controls.selected = h.second;
        yield* h.refresh();

        expect(h.acquisitions).toEqual([
          { binaryPath: "", path: h.instancePath },
          { binaryPath: "", path: h.instancePath },
        ]);
        const agentLaunches = h.launches.filter((launch) => launch.tempDirectory !== undefined);
        expect(agentLaunches.map((launch) => launch.command)).toEqual([
          h.first.executablePath,
          h.second.executablePath,
        ]);
        for (const launch of agentLaunches) {
          expect(launch.args).toEqual([
            "acp",
            "--gemini-dir",
            h.profileDirectory,
            "--app-data-dir",
            "antigravity-acp",
          ]);
          expect(launch.profileDirectory).toBe(h.profileDirectory);
          expect(launch.forceFileStorage).toBe("1");
          expect(launch.extendEnv).toBe(false);
        }
        for (const launch of h.launches) expect(launch.credentialKeys).toEqual([]);
        expect(h.releases).toEqual([h.first.version, h.second.version]);
        const requests = yield* h.readRequests;
        expect(requests.map((request) => request.method)).toEqual([
          "initialize",
          "auth/login",
          "session/new",
          "session/set_config_option",
          "session/set_config_option",
          "initialize",
          "auth/login",
          "session/new",
          "session/set_config_option",
          "session/set_config_option",
        ]);
        expect(
          requests
            .filter((request) => request.method === "auth/login")
            .map((request) => request.params?.methodId),
        ).toEqual(["oauth-personal", "oauth-personal"]);
        expect(
          requests
            .filter((request) => request.method === "session/new")
            .map((request) => request.params?.mcpServers),
        ).toEqual([[], []]);
        yield* h.assertClosed;
        yield* h.instance.textGeneration
          .generateThreadTitle({
            cwd: h.profileDirectory,
            message: "Name this thread",
            modelSelection: { instanceId: h.instance.instanceId, model: "gemini-test-low" },
          })
          .pipe(Effect.ignore);
        const workspace = yield* h.fs.makeTempDirectoryScoped({ prefix: "zerocode-ag-chat-" });
        const threadId = ThreadId.make("thread-antigravity-capabilities");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: workspace,
        });
        const modelSelection = { instanceId: h.instance.instanceId, model: "gemini-test-low" };
        const session = yield* h.instance.orchestrationAdapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-capabilities"),
          modelSelection,
          runtimePolicy,
        });
        yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });

        const helper = {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          session: { notices: {}, compaction: {} },
        };
        expect(
          (yield* h.readRequests)
            .filter((request) => request.method === "initialize")
            .map((request) => request.params?.clientCapabilities),
        ).toEqual([
          // Two model refreshes, then thread title generation.
          helper,
          helper,
          helper,
          {
            fs: { readTextFile: true, writeTextFile: false },
            terminal: false,
            session: { notices: {}, compaction: {} },
            elicitation: { form: {} },
          },
        ]);

        // The agy CLI rejects `yolo` and `auto_edit`; it stays in `default` and ZeroCode answers its requests.
        h.controls.selected = yield* h.makeExecutable("runtime cli", { initialMode: "auto_edit" });
        for (const runtimeMode of ["full-access", "auto-accept-edits"] as const) {
          const requestsBefore = (yield* h.readRequests).length;
          const cliThreadId = ThreadId.make(`thread-antigravity-cli-${runtimeMode}`);
          const cliPolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode,
            interactionMode: "default",
            cwd: workspace,
          });
          const cliSession = yield* h.instance.orchestrationAdapter.openSession({
            threadId: cliThreadId,
            providerSessionId: ProviderSessionId.make(`provider-session-cli-${runtimeMode}`),
            modelSelection,
            runtimePolicy: cliPolicy,
          });
          yield* cliSession.ensureThread({
            threadId: cliThreadId,
            modelSelection,
            runtimePolicy: cliPolicy,
          });
          expect(h.launches.at(-1)?.args).toEqual([
            "acp",
            "--gemini-dir",
            h.profileDirectory,
            "--app-data-dir",
            "antigravity-acp",
          ]);
          expect(
            (yield* h.readRequests)
              .slice(requestsBefore)
              .filter(
                (request) =>
                  request.method === "session/set_config_option" &&
                  request.params?.configId === "mode",
              )
              .map((request) => request.params?.value),
          ).toEqual(["default"]);
        }
      }),
  );

  it.effect.skipIf(windowsHost)(
    "gives a thread session its own ZeroCode thread and MCP fallback environment",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({
          environment: [
            { name: "ZEROCODE_THREAD_ID", value: "thread-antigravity-ambient" },
            { name: "ZEROCODE_ACP_MCP_ENDPOINT", value: "http://127.0.0.1:9/ambient" },
            { name: "ZEROCODE_ACP_MCP_AUTHORIZATION", value: "Bearer ambient-token" },
            { name: "ZEROCODE_ACP_MCP_NODE", value: "/ambient/node" },
            { name: "ZEROCODE_ACP_MCP_ENTRYPOINT", value: "/ambient/entrypoint.mjs" },
          ],
        });
        yield* h.refresh();
        const endpoint = "http://127.0.0.1:43126/mcp";
        const threadId = ThreadId.make("thread-antigravity-process-environment");
        yield* (yield* McpProviderSessions.McpProviderSessions).set({
          environmentId: EnvironmentId.make("environment-antigravity-process-environment"),
          threadId,
          providerSessionId: "mcp-session-antigravity-process-environment",
          providerInstanceId: h.instance.instanceId,
          endpoint,
          authorizationHeader: "Bearer antigravity-thread-token",
          browserToolsAvailable: false,
        });
        // Running from source, the fallback entrypoint is this process's script.
        const entrypoint = h.path.resolve(process.argv[1]!);
        yield* Effect.scoped(
          Effect.gen(function* () {
            const workspace = yield* h.fs.makeTempDirectoryScoped({
              prefix: "zerocode-ag-environment-",
            });
            const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: workspace,
            });
            const modelSelection = { instanceId: h.instance.instanceId, model: "gemini-test-low" };
            const session = yield* h.instance.orchestrationAdapter.openSession({
              threadId,
              providerSessionId: ProviderSessionId.make(
                "provider-session-antigravity-process-environment",
              ),
              modelSelection,
              runtimePolicy,
            });
            yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
          }),
        );

        // Gemini Enterprise can strip the native MCP servers, and the documented `acp-mcp-call`
        // fallback reads these from the shell.
        const agentLaunches = h.launches.filter(
          (launch) => launch.command === h.first.executablePath,
        );
        expect(agentLaunches).toHaveLength(2);
        expect(agentLaunches[1]?.environment).toMatchObject({
          ZEROCODE_THREAD_ID: threadId,
          ZEROCODE_ACP_MCP_ENDPOINT: endpoint,
          ZEROCODE_ACP_MCP_AUTHORIZATION: "Bearer antigravity-thread-token",
          ZEROCODE_ACP_MCP_NODE: process.execPath,
          ZEROCODE_ACP_MCP_ENTRYPOINT: entrypoint,
        });
        // Model refresh and sign-in launches are not part of a thread.
        expect(agentLaunches[0]?.environment).toMatchObject({
          ZEROCODE_THREAD_ID: "thread-antigravity-ambient",
          ZEROCODE_ACP_MCP_ENDPOINT: "http://127.0.0.1:9/ambient",
          ZEROCODE_ACP_MCP_AUTHORIZATION: "Bearer ambient-token",
          ZEROCODE_ACP_MCP_NODE: "/ambient/node",
          ZEROCODE_ACP_MCP_ENTRYPOINT: "/ambient/entrypoint.mjs",
        });
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)(
    "refuses to open a session on a PATH executable older than 1.5",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const old = yield* h.makeExecutable("runtime old", { agentVersion: "1.4.5" });
        h.controls.selected = { ...old, source: "path", version: null };
        const threadId = ThreadId.make("thread-antigravity-old-runtime");
        const modelSelection = { instanceId: h.instance.instanceId, model: "gemini-test-low" };
        const error = yield* Effect.scoped(
          Effect.gen(function* () {
            const workspace = yield* h.fs.makeTempDirectoryScoped({
              prefix: "zerocode-ag-old-runtime-",
            });
            const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: workspace,
            });
            const session = yield* h.instance.orchestrationAdapter.openSession({
              threadId,
              providerSessionId: ProviderSessionId.make("provider-session-antigravity-old-runtime"),
              modelSelection,
              runtimePolicy,
            });
            yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
          }),
        ).pipe(Effect.flip);
        const message = `Antigravity 1.4.5 does not work with this ZeroCode release. Update the Antigravity executable at ${old.executablePath} to >=1.5.12 <2, then retry.`;
        expect(knownProviderFailureMessage(error)).toBe(message);
        expect((yield* h.refresh().pipe(Effect.flip)).detail).toBe(message);
        const methods = (yield* h.readRequests).map((request) => request.method);
        expect(methods).toContain("initialize");
        expect(methods).not.toContain("session/new");
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)(
    "closes refresh processes and clears account metadata when Google sign-in is required",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.refresh();
        h.controls.selected = h.signedOut;
        const error = yield* h.refresh().pipe(Effect.flip);
        expect(error.detail).toContain("Sign in to Antigravity");
        const snapshot = yield* h.instance.snapshot.getSnapshot;
        expect(snapshot.auth.status).toBe("unauthenticated");
        expect(snapshot.models).toEqual([]);
        expect(snapshot.slashCommands).toEqual([]);
        expect(snapshot.supportsTextGeneration).toBe(false);
        expect(h.acquisitions).toHaveLength(2);
        expect(h.releases).toEqual([h.first.version, h.signedOut.version]);
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)("keeps the previous catalog when executable resolution fails", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      yield* h.refresh();
      const before = yield* h.instance.snapshot.getSnapshot;
      h.controls.failResolution = true;
      const error = yield* h.refresh().pipe(Effect.flip);
      expect(error.detail).toBe("Fixture resolution failed.");
      const after = yield* h.instance.snapshot.getSnapshot;
      expect(after.models).toEqual(before.models);
      expect(after.auth).toEqual(before.auth);
      expect(h.acquisitions).toHaveLength(2);
      expect(h.releases).toEqual([h.first.version]);
      yield* h.assertClosed;
    }),
  );

  it.effect.skipIf(windowsHost)(
    "reports the missing SOCKS dependency when session creation fails and keeps the catalog",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.refresh();
        const before = yield* h.instance.snapshot.getSnapshot;
        h.controls.selected = yield* h.makeExecutable("runtime socks", {
          newSessionErrorData: { details: "python-socks is required to use a SOCKS proxy" },
        });
        const error = yield* h.refresh().pipe(Effect.flip);
        expect(error.detail).toBe(
          "Could not refresh Antigravity models. The previous model list is unchanged. Antigravity reported: python-socks is required to use a SOCKS proxy",
        );
        const after = yield* h.instance.snapshot.getSnapshot;
        expect(after.models).toEqual(before.models);
        expect(after.auth).toEqual(before.auth);
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)(
    "never copies unrecognized agent error details into the refresh error",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.refresh();
        const before = yield* h.instance.snapshot.getSnapshot;
        const generic =
          "Could not refresh Antigravity models. The previous model list is unchanged.";
        const secret = "https://accounts.example.test/o/oauth2?code=sk-secret-123";
        h.controls.selected = yield* h.makeExecutable("runtime socks with extra", {
          newSessionErrorData: {
            details: `Traceback (most recent call last):\n  proxy ${secret}\npython-socks is required to use a SOCKS proxy`,
          },
        });
        const known = yield* h.refresh().pipe(Effect.flip);
        expect(known.detail).toBe(
          `${generic} Antigravity reported: python-socks is required to use a SOCKS proxy`,
        );

        for (const [name, data] of [
          ["runtime unknown details", { details: `Token refresh failed for ${secret}` }],
          ["runtime object details", { details: { stack: "secret frame", env: { HOME: "/" } } }],
          ["runtime no details", ["python-socks is required to use a SOCKS proxy"]],
        ] as const) {
          h.controls.selected = yield* h.makeExecutable(name, { newSessionErrorData: data });
          const error = yield* h.refresh().pipe(Effect.flip);
          expect(error.detail).toBe(generic);
        }
        const after = yield* h.instance.snapshot.getSnapshot;
        expect(after.models).toEqual(before.models);
        expect(after.auth).toEqual(before.auth);
        expect(JSON.stringify(after)).not.toContain("sk-secret-123");
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)(
    "removes runtime temp directories left by a previous server on create",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const config = yield* ServerConfig.ServerConfig;
        const instanceId = ProviderInstanceId.make("antigravity-orphan-sweep");
        const directories = yield* resolveAntigravityInstanceDirectories(
          config.stateDir,
          instanceId,
        );
        const legacyRoot = path.join(directories.profile, "antigravity-acp", "tmp");
        for (const root of [directories.runtimeTemp, legacyRoot]) {
          const orphan = path.join(root, "run-orphan", "_MEI123", "google3");
          yield* fs.makeDirectory(orphan, { recursive: true });
          yield* fs.writeFileString(path.join(orphan, "payload.bin"), "stale");
        }
        yield* AntigravityDriver.create({
          instanceId,
          displayName: "Sweep",
          enabled: false,
          config: AntigravityDriver.defaultConfig(),
          environment: [],
        }).pipe(
          Effect.provide(
            Layer.mock(AntigravityInstallation.AntigravityInstallation)({
              managedDirectory: config.stateDir,
              resolve: () => Effect.die("unused"),
              acquire: () => Effect.die("unused"),
            }),
          ),
        );
        expect(yield* fs.exists(directories.runtimeTemp)).toBe(false);
        expect(yield* fs.exists(legacyRoot)).toBe(false);
      }),
  );

  it.effect.skipIf(windowsHost)(
    "keeps catalog default thinking levels when a chat session selects another level",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({
          environment: [
            { name: "ZEROCODE_ACP_ANTIGRAVITY_THOUGHT_LEVEL", value: "1" },
            { name: "ZEROCODE_ACP_RESUME_THOUGHT_LEVEL", value: "xhigh" },
          ],
        });
        yield* h.refresh();
        const levelOf = (snapshot: ServerProvider, slug: string) => {
          const option = snapshot.models
            .find((model) => model.slug === slug)
            ?.capabilities?.optionDescriptors?.find(
              (descriptor) => descriptor.id === "thought_level",
            );
          return option?.type === "select" ? option.currentValue : undefined;
        };

        const refreshed = yield* h.instance.snapshot.getSnapshot;
        expect(levelOf(refreshed, "gemini-test-low")).toBe("high");
        expect(levelOf(refreshed, "gemini-test-high")).toBe("medium");

        const threadId = ThreadId.make("thread-antigravity-thought-level");
        const xhighSelection = {
          instanceId: h.instance.instanceId,
          model: "gemini-test-low",
          options: [{ id: "thought_level", value: "xhigh" }],
        };
        const nativeSessionId = yield* Effect.scoped(
          Effect.gen(function* () {
            const workspace = yield* h.fs.makeTempDirectoryScoped({
              prefix: "zerocode-ag-thought-",
            });
            const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: workspace,
            });
            const session = yield* h.instance.orchestrationAdapter.openSession({
              threadId,
              providerSessionId: ProviderSessionId.make(
                "provider-session-antigravity-thought-level",
              ),
              modelSelection: xhighSelection,
              runtimePolicy,
            });
            const providerThread = yield* session.ensureThread({
              threadId,
              modelSelection: xhighSelection,
              runtimePolicy,
            });
            const now = yield* DateTime.now;
            yield* session.startTurn({
              appThread: {
                createdBy: "user",
                creationSource: "web",
                id: threadId,
                projectId: ProjectId.make("project-antigravity-thought-level"),
                title: "Antigravity thought level",
                providerInstanceId: h.instance.instanceId,
                modelSelection: xhighSelection,
                runtimeMode: "approval-required",
                interactionMode: "default",
                branch: null,
                worktreePath: null,
                activeProviderThreadId: providerThread.id,
                lineage: {
                  parentThreadId: null,
                  relationshipToParent: null,
                  rootThreadId: threadId,
                },
                forkedFrom: null,
                createdAt: now,
                updatedAt: now,
                archivedAt: null,
                settledOverride: null,
                settledAt: null,
                lastVisitedAt: null,
                deletedAt: null,
              },
              threadId,
              runId: RunId.make("run-antigravity-thought-level"),
              runOrdinal: 1,
              providerTurnOrdinal: 1,
              attemptId: RunAttemptId.make("attempt-antigravity-thought-level"),
              rootNodeId: NodeId.make("node-antigravity-thought-level"),
              providerThread,
              message: {
                createdBy: "user",
                creationSource: "web",
                messageId: MessageId.make("message-antigravity-thought-level"),
                text: "Say ok.",
                attachments: [],
              },
              modelSelection: xhighSelection,
              runtimePolicy,
            });
            yield* session.events.pipe(
              Stream.takeUntil((event) => event.type === "turn.terminal"),
              Stream.runDrain,
            );
            const nativeId = providerThread.nativeThreadRef?.nativeId;
            if (!nativeId) {
              return yield* Effect.die("Expected Antigravity session to have a native thread id");
            }
            return nativeId;
          }),
        );

        const afterLiveSession = yield* h.instance.snapshot.getSnapshot;
        expect(levelOf(afterLiveSession, "gemini-test-low")).toBe("high");
        expect(levelOf(afterLiveSession, "gemini-test-high")).toBe("medium");
        expect(
          afterLiveSession.models.find((model) => model.slug === "gemini-test-low")?.isDefault,
        ).toBe(true);
        expect(
          (yield* h.readRequests)
            .filter(
              (request) =>
                request.method === "session/set_config_option" &&
                request.params?.configId === "thought_level",
            )
            .map((request) => request.params?.value),
        ).toEqual(["xhigh"]);

        // Resuming a session whose saved level is xhigh must also keep the catalog default.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const workspace = yield* h.fs.makeTempDirectoryScoped({
              prefix: "zerocode-ag-thought-resume-",
            });
            const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: workspace,
            });
            const resumed = yield* h.instance.orchestrationAdapter.openSession({
              threadId,
              providerSessionId: ProviderSessionId.make(
                "provider-session-antigravity-thought-level-resumed",
              ),
              modelSelection: xhighSelection,
              runtimePolicy,
              initialNativeThreadId: nativeSessionId,
            });
            yield* resumed.ensureThread({
              threadId,
              modelSelection: xhighSelection,
              runtimePolicy,
            });
          }),
        );
        expect(levelOf(yield* h.instance.snapshot.getSnapshot, "gemini-test-low")).toBe("high");
        yield* h.assertClosed;
      }),
  );
});

const usageLayerDeps = ServerConfig.layerTest(process.cwd(), {
  prefix: "zerocode-antigravity-driver-usage-",
}).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.provideMerge(ServerSettings.layerTest({ backgroundActivity: { profile: "performance" } })),
  Layer.provideMerge(
    Layer.mock(BackgroundPolicy.BackgroundPolicy)({
      shouldRunScopeWork: () => Effect.succeed(true),
    }),
  ),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
  Layer.provideMerge(ModelManifest.layerTest),
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(McpProviderSessions.layer),
);
const usageLayerTest = ProviderHostLive.layer.pipe(
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(usageLayerDeps),
);

it.layer(usageLayerTest)("AntigravityDriver usage limits", (it) => {
  const makeUsagePayload = (remainingFraction: number) =>
    JSON.stringify({
      conversation_id: "",
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-weekly",
                  window: "weekly",
                  remaining_fraction: remainingFraction,
                  reset_time: "2026-12-03T11:11:37Z",
                },
                {
                  id: "gemini-5h",
                  window: "5h",
                  remaining_fraction: remainingFraction,
                  reset_time: "2026-11-29T18:17:47Z",
                },
              ],
            },
            {
              name: "Claude and GPT models",
              buckets: [
                {
                  id: "3p-weekly",
                  window: "weekly",
                  remaining_fraction: 0,
                  reset_time: "2026-12-02T22:32:20Z",
                },
                {
                  id: "3p-5h",
                  window: "5h",
                  disabled: true,
                  remaining_fraction: 1,
                },
              ],
            },
          ],
        },
      },
    });

  const makeUsageDriver = Effect.fn("AntigravityDriverTest.makeUsageDriver")(function* (options: {
    readonly writeToken: boolean;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    const instanceId = ProviderInstanceId.make(
      `antigravity-usage-${options.writeToken ? "signed-in" : "signed-out"}`,
    );
    const directories = yield* resolveAntigravityInstanceDirectories(config.stateDir, instanceId);
    if (options.writeToken) {
      const acpDir = path.join(directories.profile, "antigravity-acp");
      yield* fs.makeDirectory(acpDir, { recursive: true });
      yield* fs.writeFileString(path.join(acpDir, "antigravity-oauth-token"), "oauth-token-body");
    }

    const spawnsRef = yield* Ref.make(0);
    const resolvesRef = yield* Ref.make(0);
    const acquisitionsRef = yield* Ref.make(0);
    const fractions = [0.9, 0.4, 0.2, 0.1, 0.05];

    const installationLayer = Layer.mock(AntigravityInstallation.AntigravityInstallation)({
      managedDirectory: config.stateDir,
      resolve: () =>
        Ref.update(resolvesRef, (count) => count + 1).pipe(
          Effect.as({
            executablePath: "/mock/agy",
            source: "managed" as const,
            version: "1.5.20",
            managedVersionDirectory: config.stateDir,
          }),
        ),
      acquire: () =>
        Ref.update(acquisitionsRef, (count) => count + 1).pipe(
          Effect.as({
            executablePath: "/mock/agy",
            source: "managed" as const,
            version: "1.5.20",
            managedVersionDirectory: config.stateDir,
          }),
        ),
    });

    const mockSpawner = ChildProcessSpawner.make(() =>
      Effect.gen(function* () {
        const index = yield* Ref.getAndUpdate(spawnsRef, (count) => count + 1);
        const fraction = fractions[index] ?? fractions.at(-1)!;
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(100 + index),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.encodeText(Stream.make(makeUsagePayload(fraction))),
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        });
      }),
    );

    const instance = yield* AntigravityDriver.create({
      instanceId,
      displayName: "Antigravity Usage",
      enabled: true,
      config: AntigravityDriver.defaultConfig(),
      environment: [],
    }).pipe(
      Effect.provide(installationLayer),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, mockSpawner),
    );

    return { instance, spawnsRef, resolvesRef, acquisitionsRef };
  });

  it.effect("does not spawn agy during periodic health checks or refresh when signed out", () =>
    Effect.gen(function* () {
      const { instance, spawnsRef, resolvesRef, acquisitionsRef } = yield* makeUsageDriver({
        writeToken: false,
      });
      const stepMinute = Effect.gen(function* () {
        const nextCheck = yield* instance.snapshot.streamChanges.pipe(
          Stream.take(1),
          Stream.runHead,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        yield* TestClock.adjust("1 minute");
        yield* Fiber.join(nextCheck);
        yield* Effect.yieldNow;
      });

      const initialReady = yield* instance.snapshot.streamChanges.pipe(
        Stream.filter((snapshot) => snapshot.installed),
        Stream.take(1),
        Stream.runHead,
        Effect.forkChild,
      );
      yield* Effect.yieldNow;
      yield* Fiber.join(initialReady);
      yield* Effect.yieldNow;

      yield* stepMinute;
      yield* stepMinute;
      yield* stepMinute;
      const refreshed = yield* instance.snapshot.refresh;

      expect(refreshed.usageLimits).toBeUndefined();
      expect(yield* Ref.get(resolvesRef)).toBe(5);
      expect(yield* Ref.get(spawnsRef)).toBe(0);
      expect(yield* Ref.get(acquisitionsRef)).toBe(0);
    }),
  );

  it.effect(
    "caches /usage for 5 minutes across 1-minute health checks and invalidates on explicit refresh",
    () =>
      Effect.gen(function* () {
        const { instance, spawnsRef, resolvesRef, acquisitionsRef } = yield* makeUsageDriver({
          writeToken: true,
        });
        const stepMinute = Effect.gen(function* () {
          const nextCheck = yield* instance.snapshot.streamChanges.pipe(
            Stream.take(1),
            Stream.runHead,
            Effect.forkChild,
          );
          yield* Effect.yieldNow;
          yield* TestClock.adjust("1 minute");
          const result = yield* Fiber.join(nextCheck);
          yield* Effect.yieldNow;
          return result;
        });

        const waitForGeminiPercent = (expected: number) =>
          Effect.gen(function* () {
            const fiber = yield* instance.snapshot.streamChanges.pipe(
              Stream.filter((snapshot) => {
                const value = snapshot.usageLimits?.windows.find(
                  (w) => w.id === "gemini-5h",
                )?.usedPercent;
                return value !== undefined && Math.abs(value - expected) < 0.001;
              }),
              Stream.take(1),
              Stream.runHead,
              Effect.forkChild,
            );
            yield* Effect.yieldNow;
            return fiber;
          });

        const initialLimits = yield* waitForGeminiPercent(10);
        const first = yield* Fiber.join(initialLimits);
        yield* Effect.yieldNow;
        expect(first._tag).toBe("Some");
        if (first._tag === "Some") {
          expect(first.value.usageLimits?.windows.find((w) => w.id === "3p-5h")?.usedPercent).toBe(
            100,
          );
          expect(first.value.usageLimits?.credentialFingerprint).toMatch(/^[a-f0-9]{64}$/);
        }
        expect(yield* Ref.get(spawnsRef)).toBe(1);
        expect(yield* Ref.get(acquisitionsRef)).toBe(1);

        // Four consecutive 1-minute health checks run probe but hit the 5-minute TTL cache with zero spawns.
        for (let minute = 0; minute < 4; minute += 1) {
          yield* stepMinute;
        }
        expect(yield* Ref.get(resolvesRef)).toBe(5);
        expect(yield* Ref.get(spawnsRef)).toBe(1);

        // At 5 minutes the TTL expires and the next automatic check refreshes once.
        const atFiveMinutes = yield* waitForGeminiPercent(60);
        yield* TestClock.adjust("1 minute");
        yield* Fiber.join(atFiveMinutes);
        yield* Effect.yieldNow;
        expect(yield* Ref.get(resolvesRef)).toBe(6);
        expect(yield* Ref.get(spawnsRef)).toBe(2);
        expect(
          (yield* instance.snapshot.getSnapshot).usageLimits?.windows.find(
            (w) => w.id === "gemini-5h",
          )?.usedPercent,
        ).toBeCloseTo(60, 6);

        // User-triggered snapshot.refresh invalidates the cache immediately inside the TTL window.
        const manualRefresh = yield* instance.snapshot.refresh;
        expect(yield* Ref.get(spawnsRef)).toBe(3);
        expect(
          manualRefresh.usageLimits?.windows.find((w) => w.id === "gemini-5h")?.usedPercent,
        ).toBeCloseTo(80, 6);

        // refreshUsage also invalidates the cache immediately.
        yield* instance.snapshot.refreshUsage!;
        expect(yield* Ref.get(spawnsRef)).toBe(4);
        expect(
          (yield* instance.snapshot.getSnapshot).usageLimits?.windows.find(
            (w) => w.id === "gemini-5h",
          )?.usedPercent,
        ).toBeCloseTo(90, 6);

        // invalidateCaches clears the cache so the next check fetches fresh data.
        const afterInvalidate = yield* waitForGeminiPercent(95);
        yield* instance.invalidateCaches!;
        yield* TestClock.adjust("1 minute");
        yield* Fiber.join(afterInvalidate);
        expect(yield* Ref.get(spawnsRef)).toBe(5);
        expect(
          (yield* instance.snapshot.getSnapshot).usageLimits?.windows.find(
            (w) => w.id === "gemini-5h",
          )?.usedPercent,
        ).toBeCloseTo(95, 6);
      }),
  );

  it.effect("coalesces concurrent usage limit probes into a single spawn", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const instanceId = ProviderInstanceId.make("antigravity-usage-coalesce");
      const directories = yield* resolveAntigravityInstanceDirectories(config.stateDir, instanceId);
      const acpDir = path.join(directories.profile, "antigravity-acp");
      yield* fs.makeDirectory(acpDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(acpDir, "antigravity-oauth-token"),
        "oauth-token-coalesce",
      );

      const probeStarted = yield* Deferred.make<void>();
      const releaseProbe = yield* Deferred.make<void>();
      const spawnsRef = yield* Ref.make(0);

      const installationLayer = Layer.mock(AntigravityInstallation.AntigravityInstallation)({
        managedDirectory: config.stateDir,
        resolve: () =>
          Effect.succeed({
            executablePath: "/mock/agy",
            source: "managed",
            version: "1.5.20",
            managedVersionDirectory: config.stateDir,
          }),
        acquire: () =>
          Effect.succeed({
            executablePath: "/mock/agy",
            source: "managed",
            version: "1.5.20",
            managedVersionDirectory: config.stateDir,
          }),
      });

      const mockSpawner = ChildProcessSpawner.make(() =>
        Effect.gen(function* () {
          yield* Ref.update(spawnsRef, (count) => count + 1);
          yield* Deferred.succeed(probeStarted, undefined).pipe(Effect.ignore);
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(200),
            exitCode: Deferred.await(releaseProbe).pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.encodeText(Stream.make(makeUsagePayload(0.75))),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          });
        }),
      );

      const instance = yield* AntigravityDriver.create({
        instanceId,
        displayName: "Antigravity Coalesce",
        enabled: true,
        config: AntigravityDriver.defaultConfig(),
        environment: [],
      }).pipe(
        Effect.provide(installationLayer),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, mockSpawner),
      );

      // Startup probe has started and is blocked on releaseProbe; a concurrent periodic check
      // waits and reuses the 5-minute TTL cache once the in-flight probe completes.
      yield* Deferred.await(probeStarted);
      const publishedLimits = yield* instance.snapshot.streamChanges.pipe(
        Stream.filter((snapshot) => snapshot.usageLimits !== undefined),
        Stream.take(1),
        Stream.runHead,
        Effect.forkChild,
      );
      const concurrentCheck = yield* Effect.forkChild(TestClock.adjust("1 minute"));
      yield* Effect.yieldNow;
      yield* Deferred.succeed(releaseProbe, undefined);
      yield* Fiber.join(concurrentCheck);
      const published = yield* Fiber.join(publishedLimits);

      expect(yield* Ref.get(spawnsRef)).toBe(1);
      expect(published._tag).toBe("Some");
      if (published._tag === "Some") {
        expect(
          published.value.usageLimits?.windows.find((w) => w.id === "gemini-5h")?.usedPercent,
        ).toBeCloseTo(25, 6);
      }
    }),
  );

  it.effect(
    "tracks usage probe with authFlow.withProcess, uses runtimeTemp, and skips oauth-business",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const config = yield* ServerConfig.ServerConfig;

        // 1. oauth-business must never probe antigravity-oauth-token even if a stale file exists.
        const businessId = ProviderInstanceId.make("antigravity-usage-business");
        const businessDirs = yield* resolveAntigravityInstanceDirectories(
          config.stateDir,
          businessId,
        );
        yield* fs.makeDirectory(path.join(businessDirs.profile, "antigravity-acp"), {
          recursive: true,
        });
        yield* fs.writeFileString(
          path.join(businessDirs.profile, "antigravity-acp", "antigravity-oauth-token"),
          "stale-personal-token",
        );
        const businessSpawns = yield* Ref.make(0);
        const businessInstance = yield* AntigravityDriver.create({
          instanceId: businessId,
          displayName: "Antigravity Enterprise",
          enabled: true,
          config: {
            ...AntigravityDriver.defaultConfig(),
            authMethod: "oauth-business",
            gcpProject: "my-project",
            gcpLocation: "us-central1",
          },
          environment: [],
        }).pipe(
          Effect.provide(
            Layer.mock(AntigravityInstallation.AntigravityInstallation)({
              managedDirectory: config.stateDir,
              resolve: () =>
                Effect.succeed({
                  executablePath: "/mock/agy",
                  source: "managed" as const,
                  version: "1.5.20",
                  managedVersionDirectory: config.stateDir,
                }),
              acquire: () =>
                Effect.succeed({
                  executablePath: "/mock/agy",
                  source: "managed" as const,
                  version: "1.5.20",
                  managedVersionDirectory: config.stateDir,
                }),
            }),
          ),
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() =>
              Ref.update(businessSpawns, (count) => count + 1).pipe(
                Effect.andThen(Effect.die("oauth-business must not spawn usage probe")),
              ),
            ),
          ),
        );
        const businessSnap = yield* businessInstance.snapshot.refresh;
        expect(businessSnap.auth.type).toBe("oauth-business");
        expect(businessSnap.usageLimits).toBeUndefined();
        expect(yield* Ref.get(businessSpawns)).toBe(0);

        // 2. Active usage probe uses runtimeTemp and its scope is closed when logout runs.
        const personalId = ProviderInstanceId.make("antigravity-usage-logout-cancel");
        const personalDirs = yield* resolveAntigravityInstanceDirectories(
          config.stateDir,
          personalId,
        );
        yield* fs.makeDirectory(path.join(personalDirs.profile, "antigravity-acp"), {
          recursive: true,
        });
        yield* fs.writeFileString(
          path.join(personalDirs.profile, "antigravity-acp", "antigravity-oauth-token"),
          "personal-token",
        );
        const probeEntered = yield* Deferred.make<void>();
        const leaseReleased = yield* Deferred.make<void>();
        let probeTempParent = "";
        let spawnCalls = 0;
        const personalInstance = yield* AntigravityDriver.create({
          instanceId: personalId,
          displayName: "Antigravity Personal",
          enabled: true,
          config: AntigravityDriver.defaultConfig(),
          environment: [],
        }).pipe(
          Effect.provide(
            Layer.mock(AntigravityInstallation.AntigravityInstallation)({
              managedDirectory: config.stateDir,
              compatibility: () => Effect.undefined,
              resolve: () =>
                Effect.succeed({
                  executablePath: "/mock/agy",
                  source: "managed" as const,
                  version: "1.5.20",
                  managedVersionDirectory: config.stateDir,
                }),
              acquire: () =>
                Effect.gen(function* () {
                  if (spawnCalls > 0) {
                    return yield* new AntigravityInstallation.AntigravityInstallationError({
                      operation: "resolve",
                      detail: "logout fixture stopped after cancelling usage probe",
                    });
                  }
                  yield* Effect.addFinalizer(() =>
                    Deferred.succeed(leaseReleased, undefined).pipe(Effect.asVoid),
                  );
                  return {
                    executablePath: "/mock/agy",
                    source: "managed" as const,
                    version: "1.5.20",
                    managedVersionDirectory: config.stateDir,
                  };
                }),
            }),
          ),
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make((command) =>
              Effect.gen(function* () {
                spawnCalls += 1;
                if (command._tag === "StandardCommand") {
                  const home = command.options.env?.HOME;
                  const homePath = Redacted.isRedacted(home) ? Redacted.value(home) : (home ?? "");
                  probeTempParent = path.dirname(homePath);
                }
                yield* Deferred.succeed(probeEntered, undefined).pipe(Effect.ignore);
                return ChildProcessSpawner.makeHandle({
                  pid: ChildProcessSpawner.ProcessId(205),
                  exitCode: Effect.never,
                  isRunning: Effect.succeed(true),
                  kill: () => Effect.void,
                  unref: Effect.succeed(Effect.void),
                  stdin: Sink.drain,
                  stdout: Stream.empty,
                  stderr: Stream.empty,
                  all: Stream.empty,
                  getInputFd: () => Sink.drain,
                  getOutputFd: () => Stream.empty,
                });
              }),
            ),
          ),
        );

        yield* Deferred.await(probeEntered);
        expect(probeTempParent).toBe(personalDirs.runtimeTemp);
        // Logout stops owned processes, releasing the in-flight usage probe lease immediately.
        yield* personalInstance.auth!.logout(Effect.void).pipe(Effect.exit);
        yield* Deferred.await(leaseReleased);
      }),
  );
});

it.layer(layerTest)("AntigravityDriver cross-platform regressions", (it) => {
  it.effect(
    "routes Windows .cmd codeLogin via resolveSpawnCommand, checks CLI compatibility, and maps stderr",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const config = yield* ServerConfig.ServerConfig;

        // 1. Incompatible managed CLI version is refused before spawning --login.
        const oldId = ProviderInstanceId.make("antigravity-codelogin-old-version");
        const oldSpawnCount = yield* Ref.make(0);
        const oldInstance = yield* AntigravityDriver.create({
          instanceId: oldId,
          displayName: "Old CLI",
          enabled: true,
          config: AntigravityDriver.defaultConfig(),
          environment: [],
        }).pipe(
          Effect.provide(
            Layer.mock(AntigravityInstallation.AntigravityInstallation)({
              managedDirectory: config.stateDir,
              compatibility: (version) =>
                Effect.succeed(
                  resolveProviderCompatibility(
                    ModelManifest.BUNDLED_MODEL_MANIFEST.compatibility,
                    ProviderDriverKind.make("antigravity"),
                    version,
                  ),
                ),
              resolve: () => Effect.die("unused"),
              acquire: () =>
                Effect.succeed({
                  executablePath: "C:\\tools\\agy.cmd",
                  source: "managed" as const,
                  version: "1.4.5",
                  managedVersionDirectory: config.stateDir,
                }),
            }),
          ),
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make((command) =>
              Effect.gen(function* () {
                if (command._tag === "StandardCommand" && command.args.includes("--login")) {
                  yield* Ref.update(oldSpawnCount, (c) => c + 1);
                }
                return yield* Effect.die("should not spawn");
              }),
            ),
          ),
        );
        const oldFailed = yield* oldInstance.auth!.subscribe("owner-1").pipe(
          Stream.filter((state) => state.phase === "failed"),
          Stream.take(1),
          Stream.runHead,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        yield* oldInstance.auth!.start("owner-1");
        const oldState = yield* Fiber.join(oldFailed);
        expect(oldState._tag).toBe("Some");
        if (oldState._tag === "Some") {
          expect(oldState.value.message).toContain("Antigravity 1.4.5 does not work");
        }
        expect(yield* Ref.get(oldSpawnCount)).toBe(0);

        // 2. Windows .cmd launcher gets shell dispatch via resolveSpawnCommand and maps stderr.
        const winId = ProviderInstanceId.make("antigravity-codelogin-win-cmd");
        let observedLoginShell: boolean | string | undefined;
        let observedLoginCommand = "";
        let observedLoginArgs: ReadonlyArray<string> = [];
        const baseSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const winSpawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (
              command._tag === "StandardCommand" &&
              (command.command.includes("--login") || command.args.includes("--login"))
            ) {
              observedLoginShell = command.options.shell;
              observedLoginCommand = command.command;
              observedLoginArgs = command.args.map(String);
              return ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(301),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(2)),
                isRunning: Effect.succeed(false),
                kill: () => Effect.void,
                unref: Effect.succeed(Effect.void),
                stdin: Sink.drain,
                stdout: Stream.empty,
                stderr: Stream.encodeText(
                  Stream.make("error: unrecognized arguments: --login secret-token-123\n"),
                ),
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              });
            }
            return yield* baseSpawner.spawn(command);
          }),
        );
        const winInstance = yield* AntigravityDriver.create({
          instanceId: winId,
          displayName: "Windows CMD",
          enabled: true,
          config: AntigravityDriver.defaultConfig(),
          environment: [],
        }).pipe(
          Effect.provide(
            Layer.mock(AntigravityInstallation.AntigravityInstallation)({
              managedDirectory: config.stateDir,
              compatibility: () => Effect.undefined,
              resolve: () => Effect.die("unused"),
              acquire: () =>
                Effect.succeed({
                  executablePath: "C:\\tools\\agy.cmd",
                  source: "override" as const,
                  version: null,
                  managedVersionDirectory: null,
                }),
            }),
          ),
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, winSpawner),
        );
        const winFailed = yield* winInstance.auth!.subscribe("owner-win").pipe(
          Stream.filter((state) => state.phase === "failed"),
          Stream.take(1),
          Stream.runHead,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        yield* winInstance.auth!.start("owner-win");
        const winState = yield* Fiber.join(winFailed);
        expect(observedLoginShell).toBe(true);
        expect(observedLoginCommand).toContain("agy.cmd");
        expect(observedLoginCommand).toContain("--login");
        expect(observedLoginArgs).toEqual([]);
        expect(winState._tag).toBe("Some");
        if (winState._tag === "Some") {
          expect(winState.value.message).toContain("does not support Google code sign-in");
          expect(winState.value.message).not.toContain("secret-token-123");
        }

        // 3. Rehydrates persisted supportsNativeGoals from zerocode-runtime-modes.json across restarts
        //    and ignores it when authMethod changes.
        const persistId = ProviderInstanceId.make("antigravity-persist-goals");
        const persistDirs = yield* resolveAntigravityInstanceDirectories(
          config.stateDir,
          persistId,
        );
        yield* fs.makeDirectory(persistDirs.profile, { recursive: true });
        yield* fs.writeFileString(
          path.join(persistDirs.profile, "zerocode-runtime-modes.json"),
          JSON.stringify({
            authMethod: "oauth-personal",
            modes: ["approval-required", "auto-accept-edits", "auto", "full-access"],
            supportsNativeGoals: true,
          }),
        );
        const mockInstall = Layer.mock(AntigravityInstallation.AntigravityInstallation)({
          managedDirectory: config.stateDir,
          resolve: () =>
            Effect.succeed({
              executablePath: "/mock/agy",
              source: "managed" as const,
              version: "1.5.20",
              managedVersionDirectory: config.stateDir,
            }),
          acquire: () => Effect.die("unused"),
        });
        const rehydrated = yield* AntigravityDriver.create({
          instanceId: persistId,
          displayName: "Persisted Goals",
          enabled: true,
          config: AntigravityDriver.defaultConfig(),
          environment: [],
        }).pipe(Effect.provide(mockInstall));
        expect(
          (yield* rehydrated.orchestrationAdapter.getCapabilities()).turns.supportsNativeGoals,
        ).toBe(true);

        const switchedAuth = yield* AntigravityDriver.create({
          instanceId: persistId,
          displayName: "Switched Auth",
          enabled: true,
          config: {
            ...AntigravityDriver.defaultConfig(),
            authMethod: "gemini-api-key",
            apiKey: "test-key",
          },
          environment: [],
        }).pipe(Effect.provide(mockInstall));
        expect(
          (yield* switchedAuth.orchestrationAdapter.getCapabilities()).turns.supportsNativeGoals,
        ).toBe(false);
      }),
  );

  it.effect(
    "probes all catalog models even when initial model lacks thought_level and persists thinkingLevels",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const config = yield* ServerConfig.ServerConfig;
        const nodePath = yield* HostProcess.ExecutablePath;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "zerocode-ag-catalog-probe-" });
        const instanceId = ProviderInstanceId.make(path.basename(root));
        const directories = yield* resolveAntigravityInstanceDirectories(
          config.stateDir,
          instanceId,
        );

        // Minimal cross-platform ACP agent whose initial model has NO thought_level, while a
        // second model advertises thought_level, and whose model option uses category: "model".
        const agentScript = path.join(root, "catalog-agent.mjs");
        yield* fs.writeFileString(
          agentScript,
          [
            'import readline from "node:readline";',
            "let currentModel = 'fixed-model';",
            "const configOptions = () => [",
            "  { id: 'selected_model', name: 'Model', category: 'model', type: 'select', currentValue: currentModel, options: [",
            "    { value: 'fixed-model', name: 'Fixed Model' },",
            "    { value: 'thinking-model', name: 'Thinking Model' },",
            "  ] },",
            "  ...(currentModel === 'thinking-model' ? [{ id: 'thought_level', name: 'Thinking Level', category: 'thought_level', type: 'select', currentValue: 'medium', options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }] }] : []),",
            "];",
            "const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');",
            "const rl = readline.createInterface({ input: process.stdin });",
            "rl.on('line', (line) => {",
            "  const req = JSON.parse(line);",
            "  if (req.method === 'initialize') {",
            "    send({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 1, agentInfo: { name: 'antigravity-acp', version: '1.5.20' }, authMethods: [{ id: 'oauth-personal', name: 'Google' }] } });",
            "  } else if (req.method === 'authenticate' || req.method === 'auth/login') {",
            "    send({ jsonrpc: '2.0', id: req.id, result: {} });",
            "  } else if (req.method === 'session/new') {",
            "    send({ jsonrpc: '2.0', id: req.id, result: { sessionId: 'sess-1', configOptions: configOptions() } });",
            "    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-1', update: { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'goal', description: 'Run goal' }] } } });",
            "  } else if (req.method === 'session/set_config_option') {",
            "    if (req.params?.configId === 'selected_model' || req.params?.configId === 'model') currentModel = req.params.value;",
            "    send({ jsonrpc: '2.0', id: req.id, result: { configOptions: configOptions() } });",
            "    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-1', update: { sessionUpdate: 'config_option_update', configOptions: configOptions() } } });",
            "  }",
            "});",
          ].join("\n"),
        );

        const launcherPath = windowsHost ? path.join(root, "agy.cmd") : path.join(root, "agy");
        if (windowsHost) {
          yield* fs.writeFileString(
            launcherPath,
            `@echo off\r\n"${nodePath}" "${agentScript}" %*\r\n`,
          );
        } else {
          yield* fs.writeFileString(
            launcherPath,
            `#!/bin/sh\nexec "${nodePath}" "${agentScript}" "$@"\n`,
          );
          yield* fs.chmod(launcherPath, 0o755);
        }

        const mockInstall = Layer.mock(AntigravityInstallation.AntigravityInstallation)({
          managedDirectory: config.stateDir,
          compatibility: () => Effect.undefined,
          resolve: () =>
            Effect.succeed({
              executablePath: launcherPath,
              source: "override" as const,
              version: null,
              managedVersionDirectory: null,
            }),
          acquire: () =>
            Effect.succeed({
              executablePath: launcherPath,
              source: "override" as const,
              version: null,
              managedVersionDirectory: null,
            }),
        });

        const instance = yield* AntigravityDriver.create({
          instanceId,
          displayName: "Catalog Probe",
          enabled: true,
          config: AntigravityDriver.defaultConfig(),
          environment: [],
        }).pipe(Effect.provide(mockInstall));

        yield* instance.refreshModels!();
        const snapshot = yield* instance.snapshot.getSnapshot;
        expect(
          snapshot.models.find((model) => model.slug === "thinking-model")?.capabilities
            ?.optionDescriptors?.[0],
        ).toMatchObject({ id: "thought_level", currentValue: "medium" });
        expect(
          snapshot.models.find((model) => model.slug === "fixed-model")?.capabilities
            ?.optionDescriptors,
        ).toEqual([]);
        expect(
          (yield* instance.orchestrationAdapter.getCapabilities()).turns.supportsNativeGoals,
        ).toBe(true);

        // Verify persisted metadata survives driver recreation.
        const persistedRaw = yield* fs.readFileString(
          path.join(directories.profile, "zerocode-runtime-modes.json"),
        );
        expect(persistedRaw).toContain('"supportsNativeGoals":true');
        expect(persistedRaw).toContain('"thinking-model"');

        const restarted = yield* AntigravityDriver.create({
          instanceId,
          displayName: "Catalog Probe Restarted",
          enabled: true,
          config: AntigravityDriver.defaultConfig(),
          environment: [],
        }).pipe(Effect.provide(mockInstall));
        expect(
          (yield* restarted.orchestrationAdapter.getCapabilities()).turns.supportsNativeGoals,
        ).toBe(true);
      }),
  );
});
