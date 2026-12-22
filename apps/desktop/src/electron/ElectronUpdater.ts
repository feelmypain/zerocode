// @effect-diagnostics nodeBuiltinImport:off -- Runs the same shell command electron-updater would, without blocking.
import * as NodeChildProcess from "node:child_process";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import type { AppImageUpdater, autoUpdater as ElectronAutoUpdater } from "electron-updater";

type AutoUpdater = typeof ElectronAutoUpdater;
type ElectronUpdaterModule = typeof import("electron-updater");
type SpawnLog = (cmd: string, args?: Array<string>, ...rest: Array<unknown>) => Promise<boolean>;

let electronUpdaterModulePromise: Promise<ElectronUpdaterModule> | undefined;

const loadElectronUpdaterModule = (): Promise<ElectronUpdaterModule> =>
  (electronUpdaterModulePromise ??= import("electron-updater").catch((error) => {
    electronUpdaterModulePromise = undefined;
    throw error;
  }));

const loadAutoUpdater = Effect.promise(() =>
  loadElectronUpdaterModule().then((mod) => mod.autoUpdater),
);

// Electron holds the AppImage runtime's keepalive pipe and some files without O_CLOEXEC; a
// relaunched AppImage inherits them, so old runtimes and FUSE mounts never exit. bash (AppRun
// already needs it; dash cannot close multi-digit fds) closes them before exec'ing the AppImage.
// -p skips BASH_ENV and exported functions in the helper only; the AppImage still receives both.
const CLOSE_INHERITED_FDS_THEN_EXEC =
  'for fd in /proc/self/fd/*; do fd=${fd##*/}; case $fd in *[!0-9]*|[012]) ;; *) eval "exec $fd>&-" ;; esac; done; exec "$@"';

const relaunchWithoutInheritedDescriptors = (
  AppImageUpdaterCtor: ElectronUpdaterModule["AppImageUpdater"],
  updater: AppImageUpdater,
) => {
  const spawnLog = (AppImageUpdaterCtor.prototype as unknown as { spawnLog: SpawnLog }).spawnLog;
  (updater as unknown as { spawnLog: SpawnLog }).spawnLog = function (cmd, args = [], ...rest) {
    return spawnLog.call(
      this,
      "bash",
      ["-p", "-c", CLOSE_INHERITED_FDS_THEN_EXEC, cmd, cmd, ...args],
      ...rest,
    );
  };
};

interface PackageUpdaterInternals {
  readonly installerPath: string | null;
  readonly downloadedUpdateHelper: { readonly downloadedFileInfo: unknown } | null;
  quitAndInstallCalled: boolean;
  readonly app: { relaunch: () => void };
  readonly _logger: {
    info: (message: string) => void;
    warn: (message: string) => void;
    error: (message: string) => void;
  };
  hasCommand: (cmd: string) => boolean;
  detectPackageManager: (pms: Array<string>) => string;
  runCommandWithSudoIfNeeded: (commandWithArgs: Array<string>) => string;
  spawnSyncLog: (cmd: string, args?: Array<string>, env?: object) => string;
  sanitizeEnvPath: (envPath: string) => string;
  doInstall: (options: { readonly isForceRunAfter: boolean }) => boolean;
  quitAndInstall: (isSilent: boolean, isForceRunAfter: boolean) => void;
}

// electron-updater runs pkexec/sudo and the package manager through spawnSync, which freezes the
// main thread for the whole polkit prompt and install. This resolves the exact command it would
// run (sudo choice, quoting, PATH sanitizing) and runs it asynchronously instead.
const runWithSudoInBackground = (
  updater: PackageUpdaterInternals,
  commandWithArgs: Array<string>,
) => {
  const { spawnSyncLog } = updater;
  let resolved: { cmd: string; args: Array<string> } | undefined;
  updater.spawnSyncLog = function (cmd, args = [], env) {
    if (cmd === "command") return spawnSyncLog.call(this, cmd, args, env);
    resolved = { cmd, args };
    return "";
  };
  try {
    updater.runCommandWithSudoIfNeeded(commandWithArgs);
  } finally {
    delete (updater as Partial<PackageUpdaterInternals>).spawnSyncLog;
  }
  const { cmd, args } = resolved!;
  updater._logger.info(`Executing: ${cmd} with args: ${args}`);
  return new Promise<void>((resolve, reject) => {
    const child = NodeChildProcess.spawn(cmd, args, {
      env: { ...process.env, PATH: updater.sanitizeEnvPath(process.env.PATH ?? "") },
      shell: true,
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.once("error", reject);
    child.once("close", (status) => {
      if (status === 0) return resolve();
      updater._logger.error(stderr);
      reject(new Error(`Command ${cmd} exited with code ${status}`));
    });
  });
};

const runDebInstall = async (
  DebUpdaterCtor: ElectronUpdaterModule["DebUpdater"],
  updater: PackageUpdaterInternals,
  installerPath: string,
) => {
  if (!updater.hasCommand("dpkg") && !updater.hasCommand("apt")) {
    throw new Error("Neither dpkg nor apt command found. Cannot install .deb package.");
  }
  // Only the first command is recorded: the runner never throws, so upstream's fallback never runs.
  let install: Array<string> | undefined;
  DebUpdaterCtor.installWithCommandRunner(
    updater.detectPackageManager(["dpkg", "apt"]) as "dpkg" | "apt",
    installerPath,
    (commandWithArgs) => {
      install ??= commandWithArgs;
    },
    updater._logger,
  );
  await runWithSudoInBackground(updater, install!).catch((error) => {
    if (install![0] !== "dpkg") throw error;
    updater._logger.warn(String(error instanceof Error ? error.message : error));
    updater._logger.warn(
      "dpkg installation failed, trying to fix broken dependencies with apt-get",
    );
    return runWithSudoInBackground(updater, ["apt-get", "install", "-f", "-y"]);
  });
};

const runRpmInstall = async (
  RpmUpdaterCtor: ElectronUpdaterModule["RpmUpdater"],
  updater: PackageUpdaterInternals,
  installerPath: string,
) => {
  let install: Array<string> | undefined;
  RpmUpdaterCtor.installWithCommandRunner(
    updater.detectPackageManager(["zypper", "dnf", "yum", "rpm"]) as
      | "zypper"
      | "dnf"
      | "yum"
      | "rpm",
    installerPath,
    (commandWithArgs) => {
      install = commandWithArgs;
    },
    updater._logger,
  );
  await runWithSudoInBackground(updater, install!);
};

const installPackageInBackground = async (
  updater: PackageUpdaterInternals,
  runInstall: (installerPath: string) => Promise<void>,
  isSilent: boolean,
  isForceRunAfter: boolean,
) => {
  if (updater.quitAndInstallCalled) return;
  const installerPath = updater.installerPath;
  if (installerPath === null || updater.downloadedUpdateHelper?.downloadedFileInfo == null) {
    throw new Error("No update filepath provided, can't quit and install");
  }
  updater.quitAndInstallCalled = true;
  try {
    await runInstall(installerPath);
  } finally {
    updater.quitAndInstallCalled = false;
  }
  // The package is installed; let electron-updater's own quitAndInstall relaunch and quit.
  updater.doInstall = function ({ isForceRunAfter }) {
    if (isForceRunAfter) this.app.relaunch();
    return true;
  };
  try {
    updater.quitAndInstall(isSilent, isForceRunAfter);
  } finally {
    delete (updater as Partial<PackageUpdaterInternals>).doInstall;
  }
};

export type ElectronUpdaterFeedUrl = Parameters<AutoUpdater["setFeedURL"]>[0];

export class ElectronUpdaterCheckForUpdatesError extends Schema.TaggedError<ElectronUpdaterCheckForUpdatesError>()(
  "ElectronUpdaterCheckForUpdatesError",
  {
    channel: Schema.NullOr(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Electron updater failed to check for updates on channel ${this.channel ?? "default"}.`;
  }
}

export class ElectronUpdaterDownloadUpdateError extends Schema.TaggedError<ElectronUpdaterDownloadUpdateError>()(
  "ElectronUpdaterDownloadUpdateError",
  {
    channel: Schema.NullOr(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Electron updater failed to download the update on channel ${this.channel ?? "default"}.`;
  }
}

export class ElectronUpdaterQuitAndInstallError extends Schema.TaggedError<ElectronUpdaterQuitAndInstallError>()(
  "ElectronUpdaterQuitAndInstallError",
  {
    channel: Schema.NullOr(Schema.String),
    isSilent: Schema.Boolean,
    isForceRunAfter: Schema.Boolean,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Electron updater failed to quit and install the update on channel ${this.channel ?? "default"} (silent: ${this.isSilent}, force run after: ${this.isForceRunAfter}).`;
  }
}

export const ElectronUpdaterError = Schema.Union([
  ElectronUpdaterCheckForUpdatesError,
  ElectronUpdaterDownloadUpdateError,
  ElectronUpdaterQuitAndInstallError,
]);
export type ElectronUpdaterError = typeof ElectronUpdaterError.Type;

export class ElectronUpdater extends Context.Service<
  ElectronUpdater,
  {
    readonly setFeedURL: (options: ElectronUpdaterFeedUrl) => Effect.Effect<void>;
    readonly setAutoDownload: (value: boolean) => Effect.Effect<void>;
    readonly setAutoInstallOnAppQuit: (value: boolean) => Effect.Effect<void>;
    readonly setChannel: (channel: string) => Effect.Effect<void>;
    readonly setAllowPrerelease: (value: boolean) => Effect.Effect<void>;
    readonly allowDowngrade: Effect.Effect<boolean>;
    readonly setAllowDowngrade: (value: boolean) => Effect.Effect<void>;
    readonly setFullChangelog: (value: boolean) => Effect.Effect<void>;
    readonly setDisableDifferentialDownload: (value: boolean) => Effect.Effect<void>;
    readonly checkForUpdates: Effect.Effect<void, ElectronUpdaterCheckForUpdatesError>;
    readonly downloadUpdate: Effect.Effect<void, ElectronUpdaterDownloadUpdateError>;
    readonly quitAndInstall: (options: {
      readonly isSilent: boolean;
      readonly isForceRunAfter: boolean;
    }) => Effect.Effect<void, ElectronUpdaterQuitAndInstallError>;
    readonly on: <Args extends ReadonlyArray<unknown>>(
      eventName: string,
      listener: (...args: Args) => void,
    ) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("@zerocode/desktop/electron/ElectronUpdater") {}

/** @public */
export const make = ElectronUpdater.of({
  setFeedURL: Effect.fn("ElectronUpdater.setFeedURL")(function* (options) {
    const autoUpdater = yield* loadAutoUpdater;
    autoUpdater.setFeedURL(options);
  }),
  setAutoDownload: Effect.fn("ElectronUpdater.setAutoDownload")(function* (value) {
    const autoUpdater = yield* loadAutoUpdater;
    autoUpdater.autoDownload = value;
  }),
  setAutoInstallOnAppQuit: Effect.fn("ElectronUpdater.setAutoInstallOnAppQuit")(function* (value) {
    const autoUpdater = yield* loadAutoUpdater;
    autoUpdater.autoInstallOnAppQuit = value;
  }),
  setChannel: Effect.fn("ElectronUpdater.setChannel")(function* (channel) {
    const autoUpdater = yield* loadAutoUpdater;
    autoUpdater.channel = channel;
  }),
  setAllowPrerelease: Effect.fn("ElectronUpdater.setAllowPrerelease")(function* (value) {
    const autoUpdater = yield* loadAutoUpdater;
    autoUpdater.allowPrerelease = value;
  }),
  allowDowngrade: loadAutoUpdater.pipe(Effect.map((autoUpdater) => autoUpdater.allowDowngrade)),
  setAllowDowngrade: Effect.fn("ElectronUpdater.setAllowDowngrade")(function* (value) {
    const autoUpdater = yield* loadAutoUpdater;
    autoUpdater.allowDowngrade = value;
  }),
  setFullChangelog: Effect.fn("ElectronUpdater.setFullChangelog")(function* (value) {
    const autoUpdater = yield* loadAutoUpdater;
    autoUpdater.fullChangelog = value;
  }),
  setDisableDifferentialDownload: Effect.fn("ElectronUpdater.setDisableDifferentialDownload")(
    function* (value) {
      const autoUpdater = yield* loadAutoUpdater;
      autoUpdater.disableDifferentialDownload = value;
    },
  ),
  checkForUpdates: Effect.gen(function* () {
    const autoUpdater = yield* loadAutoUpdater;
    const channel = autoUpdater.channel;
    yield* Effect.tryPromise({
      try: () => autoUpdater.checkForUpdates(),
      catch: (cause) => new ElectronUpdaterCheckForUpdatesError({ channel, cause }),
    });
  }),
  downloadUpdate: Effect.gen(function* () {
    const autoUpdater = yield* loadAutoUpdater;
    const channel = autoUpdater.channel;
    yield* Effect.tryPromise({
      try: () => autoUpdater.downloadUpdate(),
      catch: (cause) => new ElectronUpdaterDownloadUpdateError({ channel, cause }),
    });
  }),
  quitAndInstall: Effect.fn("ElectronUpdater.quitAndInstall")(function* ({
    isSilent,
    isForceRunAfter,
  }) {
    const { AppImageUpdater, DebUpdater, RpmUpdater, autoUpdater } =
      yield* Effect.promise(loadElectronUpdaterModule);
    const channel = autoUpdater.channel;
    if (autoUpdater instanceof AppImageUpdater) {
      relaunchWithoutInheritedDescriptors(AppImageUpdater, autoUpdater);
    }
    if (autoUpdater instanceof DebUpdater || autoUpdater instanceof RpmUpdater) {
      const updater = autoUpdater as unknown as PackageUpdaterInternals;
      const runInstall = (installerPath: string) =>
        autoUpdater instanceof DebUpdater
          ? runDebInstall(DebUpdater, updater, installerPath)
          : runRpmInstall(RpmUpdater, updater, installerPath);
      return yield* Effect.tryPromise({
        try: () => installPackageInBackground(updater, runInstall, isSilent, isForceRunAfter),
        catch: (cause) =>
          new ElectronUpdaterQuitAndInstallError({
            channel,
            isSilent,
            isForceRunAfter,
            cause,
          }),
      });
    }
    yield* Effect.try({
      try: () => autoUpdater.quitAndInstall(isSilent, isForceRunAfter),
      catch: (cause) =>
        new ElectronUpdaterQuitAndInstallError({
          channel,
          isSilent,
          isForceRunAfter,
          cause,
        }),
    });
  }),
  on: Effect.fn("ElectronUpdater.on")(function* (eventName, listener) {
    const autoUpdater = yield* loadAutoUpdater;
    const eventTarget = autoUpdater as unknown as {
      on: (eventName: string, listener: (...args: Array<unknown>) => void) => void;
      removeListener: (eventName: string, listener: (...args: Array<unknown>) => void) => void;
    };
    const untypedListener = listener as unknown as (...args: Array<unknown>) => void;
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        eventTarget.on(eventName, untypedListener);
      }),
      () =>
        Effect.sync(() => {
          eventTarget.removeListener(eventName, untypedListener);
        }),
    );
  }),
});

export const layer = Layer.succeed(ElectronUpdater, make);
