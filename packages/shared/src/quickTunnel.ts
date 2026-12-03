import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { normalizeHostname } from "./hostClassification.ts";
import * as RelayClient from "./relayClient.ts";

const TRY_CLOUDFLARE_HOST_SUFFIX = ".trycloudflare.com";
const TRY_CLOUDFLARE_URL_PATTERN =
  /https:\/\/([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.trycloudflare\.com)(?:\/[^\s|"'`<>]*)?/iu;
const QUICK_TUNNEL_STARTUP_TIMEOUT = Duration.seconds(30);
const QUICK_TUNNEL_FORCE_KILL_AFTER = Duration.seconds(5);
const MAX_DIAGNOSTIC_LINES = 8;

export function isTryCloudflareHost(hostname: string): boolean {
  const normalized = normalizeHostname(hostname);
  return (
    normalized.endsWith(TRY_CLOUDFLARE_HOST_SUFFIX) &&
    normalized.length > TRY_CLOUDFLARE_HOST_SUFFIX.length
  );
}

/**
 * Extracts a `https://<slug>.trycloudflare.com/` base URL from `cloudflared` output.
 * Returns `null` when no valid quick tunnel URL is present.
 */
export function extractTryCloudflareUrl(text: string): string | null {
  const match = TRY_CLOUDFLARE_URL_PATTERN.exec(text);
  const host = match?.[1]?.toLowerCase();
  if (!host || !isTryCloudflareHost(host)) return null;
  return `https://${host}/`;
}

export function extractQuickTunnelDiagnostic(lines: ReadonlyArray<string>): string | undefined {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]?.trim();
    if (!line) continue;
    if (/\b(ERR|FTL|error|failed|unable)\b/iu.test(line)) {
      return line.slice(0, 240);
    }
  }
  const last = lines.at(-1)?.trim();
  return last && last.length > 0 ? last.slice(0, 240) : undefined;
}

export function buildCloudflareQuickTunnelArgs(
  targetUrl: string,
  options?: { readonly protocol?: "http2" | "quic" },
): ReadonlyArray<string> {
  return [
    "tunnel",
    "--no-autoupdate",
    "--loglevel",
    "info",
    ...(options?.protocol ? ["--protocol", options.protocol] : []),
    "--url",
    targetUrl,
  ];
}

export class QuickTunnelUnavailableError extends Schema.TaggedError<QuickTunnelUnavailableError>()(
  "QuickTunnelUnavailableError",
  {
    reason: Schema.Literals(["missing", "unsupported-platform", "install-failed"]),
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class QuickTunnelStartError extends Schema.TaggedError<QuickTunnelStartError>()(
  "QuickTunnelStartError",
  {
    message: Schema.String,
    exitCode: Schema.optional(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class QuickTunnelTimeoutError extends Schema.TaggedError<QuickTunnelTimeoutError>()(
  "QuickTunnelTimeoutError",
  {
    timeoutMs: Schema.Number,
  },
) {
  override get message(): string {
    return `Timed out waiting for try.cloudflare.com tunnel URL after ${String(Math.round(this.timeoutMs / 1000))}s.`;
  }
}

export type QuickTunnelError =
  | QuickTunnelUnavailableError
  | QuickTunnelStartError
  | QuickTunnelTimeoutError;

export const resolveCloudflaredForQuickTunnel = Effect.fn(
  "quickTunnel.resolveCloudflaredForQuickTunnel",
)(function* (options?: { readonly autoInstall?: boolean }) {
  const relayClient = yield* RelayClient.RelayClient;
  const resolved = yield* relayClient.resolve;
  if (resolved.status === "available") {
    return resolved;
  }
  if (resolved.status === "unsupported") {
    return yield* new QuickTunnelUnavailableError({
      reason: "unsupported-platform",
      message: `cloudflared is not supported on ${resolved.platform}-${resolved.arch}.`,
    });
  }
  if (options?.autoInstall === false) {
    return yield* new QuickTunnelUnavailableError({
      reason: "missing",
      message: "cloudflared is not installed. Install cloudflared or enable automatic download.",
    });
  }
  return yield* relayClient.install.pipe(
    Effect.mapError(
      (cause) =>
        new QuickTunnelUnavailableError({
          reason: "install-failed",
          message: cause.message,
          cause,
        }),
    ),
  );
});

export interface ActiveCloudflareQuickTunnel {
  readonly url: string;
  readonly host: string;
  readonly pid: number;
  readonly exitCode: Effect.Effect<number>;
}

/**
 * Starts a scoped `cloudflared tunnel --url <targetUrl>` process and waits until
 * `cloudflared` prints its assigned `https://<slug>.trycloudflare.com/` URL.
 * Closing the caller's Scope terminates `cloudflared` cleanly.
 */
export const startCloudflareQuickTunnel = Effect.fn("quickTunnel.startCloudflareQuickTunnel")(
  function* (input: {
    readonly executablePath: string;
    readonly targetUrl: string;
    readonly startupTimeout?: Duration.Input;
    readonly protocol?: "http2" | "quic";
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly onPid?: (pid: number) => Effect.Effect<Effect.Effect<void>>;
    readonly onUnexpectedExit?: (exitCode: number, diagnostic?: string) => Effect.Effect<void>;
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const childScope = yield* Scope.make("sequential");
    let forgetPid: Effect.Effect<void> = Effect.void;
    yield* Scope.addFinalizer(
      childScope,
      Effect.suspend(() => forgetPid),
    );
    yield* Effect.addFinalizer(() => Scope.close(childScope, Exit.void).pipe(Effect.ignore));

    const child = yield* spawner
      .spawn(
        ChildProcess.make(
          input.executablePath,
          buildCloudflareQuickTunnelArgs(
            input.targetUrl,
            input.protocol ? { protocol: input.protocol } : undefined,
          ),
          {
            detached: false,
            forceKillAfter: QUICK_TUNNEL_FORCE_KILL_AFTER,
            shell: false,
            stdout: "pipe",
            stderr: "pipe",
            ...(input.env ? { env: input.env } : {}),
          },
        ),
      )
      .pipe(
        Effect.provideService(Scope.Scope, childScope),
        Effect.mapError(
          (cause) =>
            new QuickTunnelStartError({
              message: `Failed to start cloudflared quick tunnel: ${String(cause)}`,
              cause,
            }),
        ),
      );

    const pid = Number(child.pid);
    if (input.onPid) {
      forgetPid = yield* input.onPid(pid);
    }

    const urlDeferred = yield* Deferred.make<string, QuickTunnelStartError>();
    const diagnosticLinesRef = yield* Ref.make<ReadonlyArray<string>>([]);
    const stoppingRef = yield* Ref.make(false);

    yield* Scope.addFinalizer(childScope, Ref.set(stoppingRef, true));

    yield* child.all.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.map((line) => line.trim()),
      Stream.filter((line) => line.length > 0),
      Stream.runForEach((line) =>
        Effect.gen(function* () {
          yield* Ref.update(diagnosticLinesRef, (lines) =>
            lines.length >= MAX_DIAGNOSTIC_LINES
              ? [...lines.slice(lines.length - MAX_DIAGNOSTIC_LINES + 1), line]
              : [...lines, line],
          );
          const extracted = extractTryCloudflareUrl(line);
          if (extracted !== null) {
            yield* Deferred.succeed(urlDeferred, extracted).pipe(Effect.ignore);
          }
        }),
      ),
      Effect.ignore,
      Effect.forkIn(childScope),
    );

    const exitDeferred = yield* Deferred.make<number>();

    yield* child.exitCode.pipe(
      Effect.map((code) => Number(code)),
      Effect.catchCause(() => Effect.succeed(-1)),
      Effect.flatMap((code) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(exitDeferred, code).pipe(Effect.ignore);
          const lines = yield* Ref.get(diagnosticLinesRef);
          const diagnostic = extractQuickTunnelDiagnostic(lines);
          const alreadyPublished = yield* Deferred.isDone(urlDeferred);
          if (!alreadyPublished) {
            yield* Deferred.fail(
              urlDeferred,
              new QuickTunnelStartError({
                message: diagnostic
                  ? `cloudflared exited before opening a quick tunnel (code ${String(code)}): ${diagnostic}`
                  : `cloudflared exited before opening a quick tunnel (code ${String(code)}).`,
                exitCode: code,
              }),
            ).pipe(Effect.ignore);
          } else if (!(yield* Ref.get(stoppingRef)) && input.onUnexpectedExit) {
            yield* input.onUnexpectedExit(code, diagnostic).pipe(Effect.ignore);
          }
        }),
      ),
      Effect.forkIn(childScope),
    );

    const startupTimeout = Duration.fromInputUnsafe(
      input.startupTimeout ?? QUICK_TUNNEL_STARTUP_TIMEOUT,
    );
    const urlOption = yield* Deferred.await(urlDeferred).pipe(
      Effect.timeoutOption(startupTimeout),
      Effect.tapError(() => Scope.close(childScope, Exit.void).pipe(Effect.ignore)),
    );

    if (Option.isNone(urlOption)) {
      yield* Scope.close(childScope, Exit.void).pipe(Effect.ignore);
      return yield* new QuickTunnelTimeoutError({
        timeoutMs: Duration.toMillis(startupTimeout),
      });
    }

    const url = urlOption.value;
    const host = new URL(url).hostname;
    return {
      url,
      host,
      pid,
      exitCode: Deferred.await(exitDeferred),
    } satisfies ActiveCloudflareQuickTunnel;
  },
);
