import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@zerocode/shared/HostProcess";
import * as Digest from "effect/crypto/Digest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import {
  parseAntigravityUsageLimitsJson,
  probeAntigravityUsageLimits,
} from "./antigravityUsageLimits.ts";

const checkedAt = "2026-11-29T13:47:58.000Z";
const isWindows = HostProcess.Platform.defaultValue() === "win32";

const VERIFIED_USAGE_JSON = JSON.stringify({
  conversation_id: "",
  status: "SUCCESS",
  command: {
    name: "usage",
    data: {
      description: "Account usage limits",
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.09248,
              reset_time: "2026-12-03T11:11:37Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0.99109,
              reset_time: "2026-11-29T18:17:47Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0,
              reset_time: "2026-12-02T22:32:20Z",
            },
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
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

const layerTest = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

describe("parseAntigravityUsageLimitsJson", () => {
  it("maps Gemini and Claude & GPT buckets with 5h before weekly and weekly-exhaustion suppression", () => {
    const limits = parseAntigravityUsageLimitsJson(VERIFIED_USAGE_JSON, {
      checkedAt,
      credentialFingerprint: "abc123",
    });

    expect(limits.checkedAt).toBe(checkedAt);
    expect(limits.credentialFingerprint).toBe("abc123");
    expect(limits.unavailable).toBeUndefined();
    expect(limits.windows).toHaveLength(4);

    // Every 5h (session) window sits ahead of weekly windows.
    expect(limits.windows.map((window) => window.kind)).toEqual([
      "session",
      "session",
      "weekly",
      "weekly",
    ]);

    const byId = new Map(limits.windows.map((window) => [window.id, window]));
    expect(byId.get("gemini-5h")).toEqual({
      id: "gemini-5h",
      kind: "session",
      label: "Gemini (5h)",
      usedPercent: expect.closeTo(0.891, 6),
      windowDurationMins: 300,
      resetsAt: "2026-11-29T18:17:47.000Z",
    });
    expect(byId.get("gemini-weekly")).toEqual({
      id: "gemini-weekly",
      kind: "weekly",
      label: "Gemini (Weekly)",
      usedPercent: expect.closeTo(90.752, 6),
      windowDurationMins: 10_080,
      resetsAt: "2026-12-03T11:11:37.000Z",
    });
    expect(byId.get("3p-weekly")).toEqual({
      id: "3p-weekly",
      kind: "weekly",
      label: "Claude & GPT (Weekly)",
      usedPercent: 100,
      windowDurationMins: 10_080,
      resetsAt: "2026-12-02T22:32:20.000Z",
    });
    // Disabled 5h bucket inherits exhaustion and reset time from the same group's exhausted weekly bucket.
    expect(byId.get("3p-5h")).toEqual({
      id: "3p-5h",
      kind: "session",
      label: "Claude & GPT (5h)",
      usedPercent: 100,
      resetsAt: "2026-12-02T22:32:20.000Z",
    });
    expect("windowDurationMins" in byId.get("3p-5h")!).toBe(false);
  });

  it("omits a disabled bucket when its own group's weekly quota is not exhausted", () => {
    const raw = JSON.stringify({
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
                  remaining_fraction: 0,
                  reset_time: "2026-12-03T11:11:37Z",
                },
              ],
            },
            {
              name: "Claude and GPT models",
              buckets: [
                {
                  id: "3p-weekly",
                  window: "weekly",
                  remaining_fraction: 0.4,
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

    const limits = parseAntigravityUsageLimitsJson(raw, { checkedAt });
    expect(limits.windows.map((window) => window.id)).toEqual(["3p-weekly", "gemini-weekly"]);
    expect(limits.windows.find((window) => window.id === "3p-weekly")?.usedPercent).toBeCloseTo(
      60,
      6,
    );
  });

  it("extracts JSON surrounded by leading notices and trailing logs and clamps percentages", () => {
    const noisy = [
      "Notice: {unclosed diagnostic brace",
      '{"unrelated": true}',
      JSON.stringify({
        status: "SUCCESS",
        command: {
          name: "usage",
          data: {
            groups: [
              {
                name: "  Custom Tier  ",
                buckets: [
                  {
                    id: "custom-monthly",
                    window: "monthly",
                    remaining_fraction: -0.25,
                  },
                  {
                    id: "custom-daily",
                    window: "daily",
                    remaining_fraction: 1.5,
                  },
                ],
              },
            ],
          },
        },
      }),
      "Cleanup complete",
    ].join("\n");

    const limits = parseAntigravityUsageLimitsJson(noisy, { checkedAt });
    expect(limits.unavailable).toBeUndefined();
    expect(limits.windows).toEqual([
      {
        id: "custom-monthly",
        kind: "monthly",
        label: "Custom Tier (Monthly)",
        usedPercent: 100,
      },
      {
        id: "custom-daily",
        kind: "other",
        label: "Custom Tier (daily)",
        usedPercent: 0,
      },
    ]);
  });

  it("returns probeFailed with fingerprint on invalid JSON, non-SUCCESS status, or empty windows", () => {
    const cases = [
      "",
      "not json at all",
      JSON.stringify({ status: "ERROR", command: { name: "usage", data: { groups: [] } } }),
      JSON.stringify({ status: "SUCCESS", command: { name: "other", data: { groups: [] } } }),
      JSON.stringify({
        status: "SUCCESS",
        command: {
          name: "usage",
          data: {
            groups: [
              {
                name: "Claude and GPT models",
                buckets: [{ id: "3p-5h", window: "5h", disabled: true, remaining_fraction: 1 }],
              },
            ],
          },
        },
      }),
    ];

    for (const raw of cases) {
      expect(
        parseAntigravityUsageLimitsJson(raw, { checkedAt, credentialFingerprint: "fp-1" }),
      ).toEqual({
        checkedAt,
        windows: [],
        credentialFingerprint: "fp-1",
        unavailable: { reason: "probeFailed" },
      });
    }
  });
});

it.layer(layerTest)("probeAntigravityUsageLimits", (it) => {
  it.effect("returns unsupported without resolving or spawning when token file is missing", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "ag-usage-missing-" });
      let resolved = 0;

      const limits = yield* probeAntigravityUsageLimits({
        profileDirectory: root,
        resolveExecutable: Effect.sync(() => {
          resolved += 1;
          return { executablePath: "agy" };
        }),
      });

      expect(resolved).toBe(0);
      expect(limits.windows).toEqual([]);
      expect(limits.unavailable).toEqual({ reason: "unsupported" });
      expect(limits.credentialFingerprint).toBeUndefined();
    }),
  );

  it.effect(
    "skips spawning for non-personal auth methods including oauth-business even if a stale token file exists",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "ag-usage-apikey-" });
        const acpDir = path.join(root, "antigravity-acp");
        yield* fs.makeDirectory(acpDir, { recursive: true });
        yield* fs.writeFileString(path.join(acpDir, "antigravity-oauth-token"), "oauth-token-data");

        let resolved = 0;
        for (const authMethod of ["oauth-business", "gemini-api-key", "agent-platform"] as const) {
          const limits = yield* probeAntigravityUsageLimits({
            profileDirectory: root,
            authMethod,
            resolveExecutable: Effect.sync(() => {
              resolved += 1;
              return { executablePath: "agy" };
            }),
          });
          expect(limits.unavailable).toEqual({ reason: "unsupported" });
        }
        expect(resolved).toBe(0);
      }),
  );

  it.effect("stages token and settings in a scoped temp home, scrubs env, and parses usage", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const digest = yield* Digest.Digest;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "ag-usage-staged-" });
      const acpDir = path.join(root, "antigravity-acp");
      yield* fs.makeDirectory(acpDir, { recursive: true });
      const tokenPayload = '{"refresh_token":"rt-test-account"}';
      const settingsPayload = '{"auth":{"type":"oauth-personal"}}\n';
      yield* fs.writeFileString(path.join(acpDir, "antigravity-oauth-token"), tokenPayload);
      yield* fs.writeFileString(path.join(acpDir, "settings.json"), settingsPayload);

      const expectedFingerprint = Hex.encode(
        yield* digest.digest(Digest.sha256, new TextEncoder().encode(tokenPayload)),
      );

      let observedCommand = "";
      let observedArgs: ReadonlyArray<string> = [];
      let observedEnv: Record<string, string | undefined> = {};
      let observedStagedToken: string | undefined;
      let observedStagedSettings: string | undefined;
      let observedTempHome = "";

      const mockSpawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          if (command._tag !== "StandardCommand") {
            return yield* Effect.die("Expected StandardCommand");
          }
          observedCommand = command.command;
          observedArgs = command.args.map(String);
          const env = command.options.env ?? {};
          observedEnv = Object.fromEntries(
            Object.entries(env).map(([key, value]) => [
              key,
              Redacted.isRedacted(value) ? Redacted.value(value) : value,
            ]),
          );
          observedTempHome = observedEnv.HOME ?? "";
          const cliDir = path.join(observedTempHome, ".gemini", "antigravity-cli");
          observedStagedToken = yield* fs.readFileString(
            path.join(cliDir, "antigravity-oauth-token"),
          );
          observedStagedSettings = yield* fs.readFileString(path.join(cliDir, "settings.json"));

          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(42),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.encodeText(Stream.make(VERIFIED_USAGE_JSON)),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          });
        }),
      );

      const limits = yield* probeAntigravityUsageLimits({
        profileDirectory: root,
        resolveExecutable: Effect.succeed({ executablePath: "/opt/bin/agy" }),
        baseEnv: {
          PATH: "/usr/bin",
          SYSTEMROOT: "C:\\Windows",
          COMSPEC: "C:\\Windows\\System32\\cmd.exe",
          PATHEXT: ".COM;.EXE;.BAT;.CMD",
          WINDIR: "C:\\Windows",
          CUSTOM_KEEP: "preserve-me",
          GEMINI_API_KEY: "bad-key",
          google_api_key: "bad-lowercase-key",
          GEMINI_HOME: "/wrong-home",
          BROWSER: "open-browser",
          CHROME_CRASHPAD_PIPE_NAME: "crashpad",
          HOME: "/real/home",
          USERPROFILE: "C:\\Users\\RealUser",
          Temp: "C:\\Users\\RealUser\\Temp",
        },
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, mockSpawner));

      expect(observedCommand).toBe("/opt/bin/agy");
      expect(observedArgs).toEqual([
        "-p",
        "/usage",
        "--output-format",
        "json",
        "--print-timeout",
        isWindows ? "60s" : "20s",
      ]);
      expect(observedStagedToken).toBe(tokenPayload);
      expect(observedStagedSettings).toBe(settingsPayload);
      expect(observedEnv.GEMINI_HOME).toBe(path.join(observedTempHome, ".gemini"));
      expect(observedEnv.USERPROFILE).toBe(observedTempHome);
      expect(observedEnv.TEMP).toBe(observedTempHome);
      expect(observedEnv.TMP).toBe(observedTempHome);
      expect(observedEnv.TMPDIR).toBe(observedTempHome);
      expect(observedEnv.SSH_CONNECTION).toBe("127.0.0.1 0 127.0.0.1 0");
      expect(observedEnv.AGY_ACP_FORCE_FILE_STORAGE).toBe("1");
      expect(observedEnv.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true");
      expect(observedEnv.CUSTOM_KEEP).toBe("preserve-me");
      expect(observedEnv.SYSTEMROOT).toBe("C:\\Windows");
      expect(observedEnv.GEMINI_API_KEY).toBeUndefined();
      expect(observedEnv.google_api_key).toBeUndefined();
      expect(observedEnv.Temp).toBeUndefined();
      expect(observedEnv.BROWSER).toBeUndefined();
      expect(observedEnv.CHROME_CRASHPAD_PIPE_NAME).toBeUndefined();
      expect(yield* fs.exists(observedTempHome)).toBe(false);

      expect(limits.credentialFingerprint).toBe(expectedFingerprint);
      expect(limits.unavailable).toBeUndefined();
      expect(limits.windows).toHaveLength(4);
    }),
  );

  it.effect("runs a real child launcher cross-platform and parses stdout JSON", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const nodePath = yield* HostProcess.ExecutablePath;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "ag-usage-real-" });
      const acpDir = path.join(root, "antigravity-acp");
      yield* fs.makeDirectory(acpDir, { recursive: true });
      yield* fs.writeFileString(path.join(acpDir, "antigravity-oauth-token"), "real-token");

      const scriptPath = path.join(root, "fake-agy.mjs");
      yield* fs.writeFileString(
        scriptPath,
        [
          'import fs from "node:fs";',
          'import path from "node:path";',
          "const cliDir = path.join(process.env.GEMINI_HOME, 'antigravity-cli');",
          "const tok = fs.readFileSync(path.join(cliDir, 'antigravity-oauth-token'), 'utf8');",
          "if (tok !== 'real-token') process.exit(2);",
          `process.stdout.write(${JSON.stringify(VERIFIED_USAGE_JSON)} + "\\n");`,
        ].join("\n"),
      );

      const launcherPath = isWindows ? path.join(root, "agy.cmd") : path.join(root, "agy");
      if (isWindows) {
        yield* fs.writeFileString(
          launcherPath,
          `@echo off\r\n"${nodePath}" "${scriptPath}" %*\r\n`,
        );
      } else {
        yield* fs.writeFileString(
          launcherPath,
          `#!/bin/sh\nexec "${nodePath}" "${scriptPath}" "$@"\n`,
        );
        yield* fs.chmod(launcherPath, 0o755);
      }

      const limits = yield* probeAntigravityUsageLimits({
        profileDirectory: root,
        resolveExecutable: Effect.succeed({ executablePath: launcherPath }),
      });

      expect(limits.unavailable).toBeUndefined();
      expect(limits.windows.map((window) => window.id)).toEqual([
        "3p-5h",
        "gemini-5h",
        "3p-weekly",
        "gemini-weekly",
      ]);
      expect(limits.credentialFingerprint).toMatch(/^[a-f0-9]{64}$/);
    }),
  );

  it.effect("returns probeFailed on timeout or non-zero exit code and cleans up temp home", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "ag-usage-fail-" });
      const acpDir = path.join(root, "antigravity-acp");
      yield* fs.makeDirectory(acpDir, { recursive: true });
      yield* fs.writeFileString(path.join(acpDir, "antigravity-oauth-token"), "token-x");

      const hungStarted = yield* Deferred.make<void>();
      let tempHome = "";
      const hungSpawner = ChildProcessSpawner.make((command) =>
        Effect.sync(() => {
          if (command._tag === "StandardCommand") {
            const home = command.options.env?.HOME;
            tempHome = Redacted.isRedacted(home) ? Redacted.value(home) : (home ?? "");
          }
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(43),
            exitCode: Deferred.succeed(hungStarted, undefined).pipe(Effect.andThen(Effect.never)),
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
      );

      const timedOutFiber = yield* probeAntigravityUsageLimits({
        profileDirectory: root,
        resolveExecutable: Effect.succeed({ executablePath: "agy" }),
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, hungSpawner),
        Effect.forkChild,
      );

      yield* Deferred.await(hungStarted);
      yield* TestClock.adjust(isWindows ? "75 seconds" : "25 seconds");
      const timedOut = yield* Fiber.join(timedOutFiber);
      expect(timedOut.unavailable).toEqual({ reason: "probeFailed" });
      expect(timedOut.credentialFingerprint).toMatch(/^[a-f0-9]{64}$/);
      expect(yield* fs.exists(tempHome)).toBe(false);

      const failSpawner = ChildProcessSpawner.make(() =>
        Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(44),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.encodeText(Stream.make(VERIFIED_USAGE_JSON)),
            stderr: Stream.encodeText(Stream.make("boom")),
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        ),
      );

      const exitedBad = yield* probeAntigravityUsageLimits({
        profileDirectory: root,
        resolveExecutable: Effect.succeed({ executablePath: "agy" }),
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, failSpawner));

      expect(exitedBad.unavailable).toEqual({ reason: "probeFailed" });
      expect(exitedBad.credentialFingerprint).toBe(timedOut.credentialFingerprint);

      const missingExec = yield* probeAntigravityUsageLimits({
        profileDirectory: root,
        resolveExecutable: Effect.undefined,
      });
      expect(missingExec.unavailable).toEqual({ reason: "probeFailed" });
      expect(missingExec.credentialFingerprint).toBe(timedOut.credentialFingerprint);
    }),
  );

  it.effect(
    "uses platform timeout budgets, custom timeouts, runtimeTemp dir, and catches cleanup errors and defects",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "ag-usage-win-resilience-" });
        const runtimeTemp = path.join(root, "runtime-tmp");
        const acpDir = path.join(root, "antigravity-acp");
        yield* fs.makeDirectory(acpDir, { recursive: true });
        yield* fs.writeFileString(path.join(acpDir, "antigravity-oauth-token"), "token-win");

        const seenPrintTimeouts: string[] = [];
        let observedTempParent = "";
        const okSpawner = ChildProcessSpawner.make((command) =>
          Effect.sync(() => {
            if (command._tag === "StandardCommand") {
              const args = command.args.map(String);
              const idx = args.indexOf("--print-timeout");
              if (idx !== -1 && args[idx + 1]) seenPrintTimeouts.push(args[idx + 1]!);
              const home = command.options.env?.HOME;
              const homePath = Redacted.isRedacted(home) ? Redacted.value(home) : (home ?? "");
              observedTempParent = path.dirname(homePath);
            }
            return ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(55),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.encodeText(Stream.make(VERIFIED_USAGE_JSON)),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            });
          }),
        );

        // Windows default uses 60s --print-timeout and creates tempHome inside tempDirectory.
        const winLimits = yield* probeAntigravityUsageLimits({
          profileDirectory: root,
          tempDirectory: runtimeTemp,
          authMethod: "oauth-personal",
          resolveExecutable: Effect.succeed({ executablePath: "/opt/bin/agy" }),
          baseEnv: { PATH: "/usr/bin" },
        }).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, okSpawner),
        );
        expect(winLimits.unavailable).toBeUndefined();
        expect(observedTempParent).toBe(runtimeTemp);

        // Custom timeout overrides platform default and scales --print-timeout cleanly.
        yield* probeAntigravityUsageLimits({
          profileDirectory: root,
          tempDirectory: runtimeTemp,
          timeoutMs: 10_000,
          authMethod: "oauth-personal",
          resolveExecutable: Effect.succeed({ executablePath: "/opt/bin/agy" }),
          baseEnv: { PATH: "/usr/bin" },
        }).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, okSpawner),
        );
        expect(seenPrintTimeouts).toEqual(["60s", "8s"]);

        // EBUSY (typed error or defect) during temp dir removal must not crash or fail the probe result.
        for (const remove of [
          () =>
            Effect.fail(
              PlatformError.systemError({
                _tag: "Busy",
                module: "FileSystem",
                method: "remove",
                description: "EBUSY: resource busy or locked",
              }),
            ),
          () => Effect.die("EBUSY: resource busy or locked"),
        ]) {
          const busyRemoveFs = FileSystem.FileSystem.of({ ...fs, remove });
          const afterBusyRemove = yield* probeAntigravityUsageLimits({
            profileDirectory: root,
            tempDirectory: runtimeTemp,
            authMethod: "oauth-personal",
            resolveExecutable: Effect.succeed({ executablePath: "/opt/bin/agy" }),
            baseEnv: { PATH: "/usr/bin" },
          }).pipe(
            Effect.provideService(FileSystem.FileSystem, busyRemoveFs),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, okSpawner),
          );
          expect(afterBusyRemove.unavailable).toBeUndefined();
        }

        // Unexpected defects inside the probe convert to probeFailed instead of crashing.
        const defectLimits = yield* probeAntigravityUsageLimits({
          profileDirectory: root,
          tempDirectory: runtimeTemp,
          authMethod: "oauth-personal",
          resolveExecutable: Effect.die("unexpected launcher defect"),
          baseEnv: { PATH: "/usr/bin" },
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, okSpawner));
        expect(defectLimits.unavailable).toEqual({ reason: "probeFailed" });
        expect(defectLimits.credentialFingerprint).toMatch(/^[a-f0-9]{64}$/);
      }),
  );
});
