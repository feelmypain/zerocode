// @effect-diagnostics nodeBuiltinImport:off -- Stands in for the commands electron-updater runs natively.
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type * as ElectronUpdaterModule from "electron-updater";
import * as NodeEvents from "node:events";
import * as NodeModule from "node:module";
import { afterEach, beforeEach, vi } from "vite-plus/test";

const electron = vi.hoisted(() => {
  const NodeModule = process.getBuiltinModule("node:module");
  const { EventEmitter } = process.getBuiltinModule("node:events");
  const require = NodeModule.createRequire(import.meta.url);
  const electronPath = NodeModule.createRequire(require.resolve("electron-updater")).resolve(
    "electron",
  );
  const calls: Array<string> = [];
  const lifecycle = new EventEmitter();
  lifecycle.on("quit", () => calls.push("quit"));
  const electronModule = new NodeModule.Module(electronPath);
  electronModule.filename = electronPath;
  electronModule.loaded = true;
  electronModule.exports = {
    app: {
      getVersion: () => "1.0.0",
      getName: () => "ZeroCode",
      isPackaged: true,
      relaunch: () => calls.push("relaunch"),
      quit: () => lifecycle.emit("quit"),
      once: () => undefined,
    },
    autoUpdater: new EventEmitter(),
  };
  require.cache[electronPath] = electronModule;
  const real = require("electron-updater") as typeof ElectronUpdaterModule;
  return { calls, lifecycle, real, current: undefined as unknown };
});

vi.mock("electron-updater", () => ({
  AppImageUpdater: electron.real.AppImageUpdater,
  DebUpdater: electron.real.DebUpdater,
  RpmUpdater: electron.real.RpmUpdater,
  get autoUpdater() {
    return electron.current;
  },
}));

import * as ElectronUpdater from "./ElectronUpdater.ts";

const childProcess = NodeModule.createRequire(import.meta.url)("node:child_process") as Record<
  "spawn" | "spawnSync",
  unknown
>;
const { spawn: realSpawn, spawnSync: realSpawnSync } = childProcess;

let available: ReadonlyArray<string> = [];
let exitCodes: Array<number> = [];
let ran: Array<string> = [];
let blocking: Array<string> = [];

beforeEach(() => {
  electron.calls.length = 0;
  [available, exitCodes, ran, blocking] = [[], [], [], []];
  vi.stubEnv("ELECTRON_BUILDER_LINUX_PACKAGE_MANAGER", "");
  childProcess.spawnSync = (command: string, args: ReadonlyArray<string>) => {
    if (command !== "command") blocking.push([command, ...args].join(" "));
    return { status: available.includes(args[1] ?? "") ? 0 : 1, stdout: "", stderr: "" };
  };
  childProcess.spawn = (command: string, args: ReadonlyArray<string>) => {
    ran.push([command, ...args].join(" "));
    const child = Object.assign(new NodeEvents.EventEmitter(), {
      stderr: new NodeEvents.EventEmitter(),
    });
    process.nextTick(() => {
      assert.notInclude(electron.calls, "relaunch");
      child.emit("close", exitCodes.shift() ?? 0);
    });
    return child;
  };
  NodeModule.syncBuiltinESMExports();
});

afterEach(() => {
  Object.assign(childProcess, { spawn: realSpawn, spawnSync: realSpawnSync });
  NodeModule.syncBuiltinESMExports();
  vi.unstubAllEnvs();
});

const install = (kind: "deb" | "rpm") =>
  Effect.gen(function* () {
    const updater =
      kind === "deb" ? new electron.real.DebUpdater() : new electron.real.RpmUpdater();
    updater.logger = null;
    Object.assign(updater, {
      downloadedUpdateHelper: {
        file: `/home/me/.cache/zerocode/pending/ZeroCode.${kind}`,
        downloadedFileInfo: { isAdminRightsRequired: false },
      },
    });
    electron.current = updater;
    const electronUpdater = yield* ElectronUpdater.ElectronUpdater;
    const quit = new Promise<void>((resolve) => electron.lifecycle.once("quit", resolve));
    yield* electronUpdater.quitAndInstall({ isSilent: true, isForceRunAfter: true });
    yield* Effect.promise(() => quit);
  }).pipe(Effect.provide(ElectronUpdater.layer));

describe("ElectronUpdater package installs", () => {
  it.effect.each([
    {
      system: "Fedora",
      kind: "rpm" as const,
      commands: ["dnf", "yum", "rpm", "pkexec"],
      expected: "dnf install --nogpgcheck -y /home/me/.cache/zerocode/pending/ZeroCode.rpm",
    },
    {
      system: "openSUSE",
      kind: "rpm" as const,
      commands: ["zypper", "rpm", "pkexec"],
      expected:
        "zypper --non-interactive --no-refresh install --allow-unsigned-rpm -f /home/me/.cache/zerocode/pending/ZeroCode.rpm",
    },
    {
      system: "Debian",
      kind: "deb" as const,
      commands: ["dpkg", "apt", "pkexec"],
      expected: "dpkg -i /home/me/.cache/zerocode/pending/ZeroCode.deb",
    },
  ])("installs the $kind on $system without blocking, then restarts", (scenario) =>
    Effect.gen(function* () {
      available = scenario.commands;
      yield* install(scenario.kind);

      assert.deepEqual(ran, [
        `pkexec --disable-internal-agent /bin/bash -c '${scenario.expected}'`,
      ]);
      assert.deepEqual(blocking, []);
      assert.deepEqual(electron.calls, ["relaunch", "quit"]);
    }),
  );

  it.effect("keeps the app running when the password prompt is dismissed", () =>
    Effect.gen(function* () {
      available = ["dnf", "pkexec"];
      exitCodes = [126];
      const error = yield* Effect.flip(install("rpm"));

      assert.equal(error._tag, "ElectronUpdaterQuitAndInstallError");
      assert.deepEqual(electron.calls, []);
    }),
  );

  it.effect("fixes missing dependencies when dpkg fails", () =>
    Effect.gen(function* () {
      available = ["dpkg", "pkexec"];
      exitCodes = [1, 0];
      yield* install("deb");

      assert.include(ran[1] ?? "", "apt-get install -f -y");
      assert.deepEqual(electron.calls, ["relaunch", "quit"]);
    }),
  );
});
