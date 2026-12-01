import {
  type AntigravityAuthMethod,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
} from "@zerocode/contracts";
import {
  resolveProviderProbeTimeoutMs,
  spawnAndCollect,
} from "@zerocode/provider-core/server/snapshotProbe";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@zerocode/provider-core/server/usageLimits";
import * as HostProcess from "@zerocode/shared/HostProcess";
import { resolveSpawnCommand } from "@zerocode/shared/shell";
import * as Cause from "effect/Cause";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as ChildProcess from "effect/process/ChildProcess";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const SESSION_MINS = 5 * 60;
const WEEK_MINS = 7 * 24 * 60;
const DEFAULT_USAGE_PROBE_TIMEOUT_MS = 25_000;
const DEFAULT_WINDOWS_USAGE_PROBE_TIMEOUT_MS = 75_000;
const utf8Decoder = new TextDecoder();

const WINDOW_KIND_ORDER: Record<ServerProviderUsageWindow["kind"], number> = {
  session: 0,
  weekly: 1,
  monthly: 2,
  other: 3,
};

const AntigravityUsageBucket = Schema.Struct({
  id: Schema.String,
  name: Schema.optional(Schema.NullOr(Schema.String)),
  window: Schema.String,
  disabled: Schema.optional(Schema.NullOr(Schema.Boolean)),
  remaining_fraction: Schema.optional(Schema.NullOr(Schema.Number)),
  reset_time: Schema.optional(Schema.NullOr(Schema.String)),
});

const AntigravityUsageGroup = Schema.Struct({
  name: Schema.String,
  buckets: Schema.Array(AntigravityUsageBucket),
});

const AntigravityUsagePayload = Schema.Struct({
  conversation_id: Schema.optional(Schema.NullOr(Schema.String)),
  status: Schema.String,
  command: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        name: Schema.optional(Schema.NullOr(Schema.String)),
        data: Schema.optional(
          Schema.NullOr(
            Schema.Struct({
              description: Schema.optional(Schema.NullOr(Schema.String)),
              groups: Schema.optional(Schema.NullOr(Schema.Array(AntigravityUsageGroup))),
            }),
          ),
        ),
      }),
    ),
  ),
});

type AntigravityUsagePayload = typeof AntigravityUsagePayload.Type;

const decodeUsagePayload = Schema.decodeUnknownOption(AntigravityUsagePayload);

const strippedProbeEnvKeys = new Set([
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_CLOUD_QUOTA_PROJECT",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GCLOUD_PROJECT",
  "CLOUDSDK_CORE_PROJECT",
  "AGY_ACP_CCPA_PROJECT",
  "AGY_ACP_ENABLE_OAUTH",
  "GEMINI_HOME",
  "AGY_ACP_FORCE_FILE_STORAGE",
  "AGY_CLI_DISABLE_AUTO_UPDATE",
  "BROWSER",
  "PYTHONUNBUFFERED",
  "ELECTRON_RUN_AS_NODE",
  "CHROME_CRASHPAD_PIPE_NAME",
  "HOME",
  "USERPROFILE",
  "TEMP",
  "TMP",
  "TMPDIR",
  "SSH_CONNECTION",
]);

function formatGroupLabel(groupName: string): string {
  const trimmed = groupName.trim();
  if (/^gemini\s+models$/iu.test(trimmed)) return "Gemini";
  if (/^claude\s+and\s+gpt\s+models$/iu.test(trimmed)) return "Claude & GPT";
  return trimmed;
}

function isoFromString(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const parsed = DateTime.make(value);
  return Option.isSome(parsed) ? DateTime.formatIso(parsed.value) : undefined;
}

function bucketWindowMeta(
  rawWindow: string,
  fallbackName: string,
): {
  readonly kind: ServerProviderUsageWindow["kind"];
  readonly windowTag: string;
  readonly windowDurationMins: number | undefined;
} {
  const normalized = rawWindow.trim().toLowerCase();
  if (normalized === "5h") {
    return { kind: "session", windowTag: "5h", windowDurationMins: SESSION_MINS };
  }
  if (normalized === "weekly") {
    return { kind: "weekly", windowTag: "Weekly", windowDurationMins: WEEK_MINS };
  }
  if (normalized === "monthly") {
    return { kind: "monthly", windowTag: "Monthly", windowDurationMins: undefined };
  }
  return {
    kind: "other",
    windowTag: rawWindow.trim() || fallbackName,
    windowDurationMins: undefined,
  };
}

function tryDecodePayload(candidate: string): AntigravityUsagePayload | undefined {
  try {
    const parsed: unknown = JSON.parse(candidate);
    const decoded = decodeUsagePayload(parsed);
    if (Option.isNone(decoded)) return undefined;
    return decoded.value;
  } catch {
    return undefined;
  }
}

function extractAntigravityUsagePayload(rawText: string): AntigravityUsagePayload | undefined {
  const trimmed = rawText.trim();
  if (!trimmed) return undefined;
  const direct = tryDecodePayload(trimmed);
  if (direct !== undefined) return direct;

  // `agy -p` may emit leading notices or trailing logs around the JSON object.
  let index = trimmed.indexOf("{");
  while (index !== -1) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let cursor = index; cursor < trimmed.length; cursor += 1) {
      const code = trimmed.charCodeAt(cursor);
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (code === 92) {
          escaped = true;
        } else if (code === 34) {
          inString = false;
        }
        continue;
      }
      if (code === 34) {
        inString = true;
      } else if (code === 123) {
        depth += 1;
      } else if (code === 125) {
        depth -= 1;
        if (depth === 0) {
          end = cursor + 1;
          break;
        }
      }
    }
    if (end !== -1) {
      const candidate = tryDecodePayload(trimmed.slice(index, end));
      if (candidate !== undefined) return candidate;
    }
    index = trimmed.indexOf("{", index + 1);
  }
  return undefined;
}

function withFingerprint(
  limits: ServerProviderUsageLimits,
  credentialFingerprint: string | undefined,
): ServerProviderUsageLimits {
  const normalized = credentialFingerprint?.trim();
  return normalized ? { ...limits, credentialFingerprint: normalized } : limits;
}

export function parseAntigravityUsageLimitsJson(
  rawText: string,
  input: { readonly checkedAt: string; readonly credentialFingerprint?: string },
): ServerProviderUsageLimits {
  const payload = extractAntigravityUsagePayload(rawText);
  const groups = payload?.command?.data?.groups;
  const commandName = payload?.command?.name;
  if (
    payload === undefined ||
    payload.status !== "SUCCESS" ||
    (commandName !== undefined && commandName !== null && commandName !== "usage") ||
    groups === undefined ||
    groups === null
  ) {
    return withFingerprint(
      makeUnavailableUsageLimits({ checkedAt: input.checkedAt, reason: "probeFailed" }),
      input.credentialFingerprint,
    );
  }

  const windows: ServerProviderUsageWindow[] = [];
  const seenIds = new Set<string>();

  for (const group of groups) {
    const shortGroup = formatGroupLabel(group.name);
    const exhaustedWeekly = group.buckets.find(
      (candidate) =>
        candidate.disabled !== true &&
        candidate.window.trim().toLowerCase() === "weekly" &&
        typeof candidate.remaining_fraction === "number" &&
        Number.isFinite(candidate.remaining_fraction) &&
        clampPercent((1 - candidate.remaining_fraction) * 100) >= 100,
    );
    const orderedBuckets = [...group.buckets].toSorted((left, right) => {
      const leftKind = bucketWindowMeta(left.window, left.id).kind;
      const rightKind = bucketWindowMeta(right.window, right.id).kind;
      return WINDOW_KIND_ORDER[leftKind] - WINDOW_KIND_ORDER[rightKind];
    });

    for (const bucket of orderedBuckets) {
      const id = bucket.id.trim();
      if (!id || seenIds.has(id)) continue;
      const fallbackName = bucket.name?.trim() || id;
      const meta = bucketWindowMeta(bucket.window, fallbackName);
      const label = shortGroup ? `${shortGroup} (${meta.windowTag})` : fallbackName;

      if (bucket.disabled === true) {
        if (exhaustedWeekly !== undefined && bucket !== exhaustedWeekly) {
          const resetsAt = isoFromString(exhaustedWeekly.reset_time);
          seenIds.add(id);
          windows.push({
            id,
            kind: meta.kind,
            label,
            usedPercent: 100,
            ...(resetsAt ? { resetsAt } : {}),
          });
        }
        continue;
      }

      if (
        typeof bucket.remaining_fraction !== "number" ||
        !Number.isFinite(bucket.remaining_fraction)
      ) {
        continue;
      }

      const usedPercent = clampPercent((1 - bucket.remaining_fraction) * 100);
      const resetsAt = isoFromString(bucket.reset_time);
      seenIds.add(id);
      windows.push({
        id,
        kind: meta.kind,
        label,
        usedPercent,
        ...(meta.windowDurationMins !== undefined
          ? { windowDurationMins: meta.windowDurationMins }
          : {}),
        ...(resetsAt ? { resetsAt } : {}),
      });
    }
  }

  if (windows.length === 0) {
    return withFingerprint(
      makeUnavailableUsageLimits({ checkedAt: input.checkedAt, reason: "probeFailed" }),
      input.credentialFingerprint,
    );
  }

  return withFingerprint(
    makeUsageLimits({ checkedAt: input.checkedAt, windows }),
    input.credentialFingerprint,
  );
}

export interface ProbeAntigravityUsageLimitsInput {
  readonly profileDirectory: string;
  readonly tempDirectory?: string;
  readonly resolveExecutable: Effect.Effect<
    { readonly executablePath: string } | undefined,
    never,
    Scope.Scope
  >;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly authMethod?: AntigravityAuthMethod;
  readonly timeoutMs?: number;
}

const resolveLinuxCaBundle = Effect.fn("antigravityUsageLimits.resolveLinuxCaBundle")(function* (
  baseEnv: NodeJS.ProcessEnv,
) {
  if (
    (yield* HostProcess.Platform) !== "linux" ||
    baseEnv.SSL_CERT_FILE !== undefined ||
    baseEnv.SSL_CERT_DIR !== undefined
  ) {
    return undefined;
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const candidate of [
    baseEnv.NIX_SSL_CERT_FILE,
    "/etc/ssl/certs/ca-bundle.crt",
    "/etc/ssl/certs/ca-certificates.crt",
    "/etc/pki/tls/certs/ca-bundle.crt",
    "/etc/ssl/cert.pem",
  ]) {
    if (
      candidate &&
      path.isAbsolute(candidate) &&
      (yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false)))
    ) {
      return candidate;
    }
  }
  return undefined;
});

function buildUsageProbeEnvironment(input: {
  readonly baseEnv: NodeJS.ProcessEnv;
  readonly tempHome: string;
  readonly geminiHome: string;
  readonly caBundlePath: string | undefined;
}): NodeJS.ProcessEnv {
  const cleaned: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(input.baseEnv)) {
    if (!strippedProbeEnvKeys.has(key.toUpperCase())) {
      cleaned[key] = value;
    }
  }
  return {
    ...cleaned,
    ...(input.caBundlePath !== undefined ? { SSL_CERT_FILE: input.caBundlePath } : {}),
    GEMINI_HOME: input.geminiHome,
    HOME: input.tempHome,
    USERPROFILE: input.tempHome,
    SSH_CONNECTION: "127.0.0.1 0 127.0.0.1 0",
    AGY_ACP_FORCE_FILE_STORAGE: "1",
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    PYTHONUNBUFFERED: "1",
    TEMP: input.tempHome,
    TMP: input.tempHome,
    TMPDIR: input.tempHome,
  };
}

export const probeAntigravityUsageLimits = Effect.fn("probeAntigravityUsageLimits")(function* (
  input: ProbeAntigravityUsageLimitsInput,
): Effect.fn.Return<
  ServerProviderUsageLimits,
  never,
  FileSystem.FileSystem | Path.Path | Digest.Digest | ChildProcessSpawner.ChildProcessSpawner
> {
  const initialCheckedAt = DateTime.formatIso(yield* DateTime.now);
  // Only oauth-personal forces file-backed token storage via SSH_CONNECTION.
  if (input.authMethod !== undefined && input.authMethod !== "oauth-personal") {
    return makeUnavailableUsageLimits({ checkedAt: initialCheckedAt, reason: "unsupported" });
  }

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;

  const acpDirectory = path.join(input.profileDirectory, "antigravity-acp");
  const tokenSourcePath = path.join(acpDirectory, "antigravity-oauth-token");
  const tokenBytes = yield* fs.readFile(tokenSourcePath).pipe(Effect.option);
  if (
    Option.isNone(tokenBytes) ||
    tokenBytes.value.byteLength === 0 ||
    utf8Decoder.decode(tokenBytes.value).trim().length === 0
  ) {
    return makeUnavailableUsageLimits({ checkedAt: initialCheckedAt, reason: "unsupported" });
  }

  const credentialFingerprint = yield* digest.digest(Digest.sha256, tokenBytes.value).pipe(
    Effect.map(Hex.encode),
    Effect.orElseSucceed(() => undefined),
  );
  const platform = yield* HostProcess.Platform;
  const baseEnv = input.baseEnv ?? (yield* HostProcess.Environment);
  const defaultTimeoutMs =
    platform === "win32" ? DEFAULT_WINDOWS_USAGE_PROBE_TIMEOUT_MS : DEFAULT_USAGE_PROBE_TIMEOUT_MS;
  const timeoutMs = resolveProviderProbeTimeoutMs(
    "antigravity",
    input.timeoutMs ?? defaultTimeoutMs,
    baseEnv,
  );
  const printTimeoutSeconds = Math.max(1, Math.floor((timeoutMs * 0.8) / 1_000));
  const caBundlePath = yield* resolveLinuxCaBundle(baseEnv);

  const probeFailed = DateTime.now.pipe(
    Effect.map((now) =>
      withFingerprint(
        makeUnavailableUsageLimits({
          checkedAt: DateTime.formatIso(now),
          reason: "probeFailed",
        }),
        credentialFingerprint,
      ),
    ),
  );

  return yield* Effect.scoped(
    Effect.gen(function* () {
      // Remove best-effort: Windows may briefly hold handles on unpacked PyInstaller files,
      // and the next driver start sweeps leftovers under runtimeTemp.
      const tempHome = yield* Effect.acquireRelease(
        Effect.gen(function* () {
          if (input.tempDirectory !== undefined) {
            yield* fs.makeDirectory(input.tempDirectory, { recursive: true });
          }
          return yield* fs.makeTempDirectory({
            ...(input.tempDirectory !== undefined ? { directory: input.tempDirectory } : {}),
            prefix: "ag-usage-",
          });
        }),
        (directory) =>
          fs.remove(directory, { recursive: true, force: true }).pipe(Effect.ignoreCause),
      );
      const geminiHome = path.join(tempHome, ".gemini");
      const stagedCliDir = path.join(geminiHome, "antigravity-cli");
      yield* fs.makeDirectory(stagedCliDir, { recursive: true, mode: 0o700 });
      yield* fs.writeFile(path.join(stagedCliDir, "antigravity-oauth-token"), tokenBytes.value, {
        mode: 0o600,
      });
      const settingsSourcePath = path.join(acpDirectory, "settings.json");
      const settingsBytes = yield* fs.readFile(settingsSourcePath).pipe(Effect.option);
      if (Option.isSome(settingsBytes)) {
        yield* fs.writeFile(path.join(stagedCliDir, "settings.json"), settingsBytes.value, {
          mode: 0o600,
        });
      }

      const env = buildUsageProbeEnvironment({
        baseEnv,
        tempHome,
        geminiHome,
        caBundlePath,
      });

      // Keep the child scope nested inside tempHome so the process exits before temp cleanup runs.
      const commandResult = yield* Effect.scoped(
        Effect.gen(function* () {
          const executable = yield* input.resolveExecutable;
          if (executable === undefined) return undefined;
          const spawnCommand = yield* resolveSpawnCommand(
            executable.executablePath,
            [
              "-p",
              "/usage",
              "--output-format",
              "json",
              "--print-timeout",
              `${printTimeoutSeconds}s`,
            ],
            { env, extendEnv: false },
          );
          return yield* spawnAndCollect(
            executable.executablePath,
            ChildProcess.make(spawnCommand.command, spawnCommand.args, {
              cwd: tempHome,
              env,
              extendEnv: false,
              shell: spawnCommand.shell,
              stdin: "ignore",
            }),
          );
        }),
      ).pipe(Effect.timeoutOption(timeoutMs));

      const checkedAt = DateTime.formatIso(yield* DateTime.now);
      if (
        Option.isNone(commandResult) ||
        commandResult.value === undefined ||
        commandResult.value.code !== 0
      ) {
        return withFingerprint(
          makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" }),
          credentialFingerprint,
        );
      }

      return parseAntigravityUsageLimitsJson(commandResult.value.stdout, {
        checkedAt,
        ...(credentialFingerprint !== undefined ? { credentialFingerprint } : {}),
      });
    }),
  ).pipe(
    Effect.catch(() => probeFailed),
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterruptsOnly(cause),
      () => probeFailed,
    ),
  );
});
