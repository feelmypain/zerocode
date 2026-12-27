// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- Persistent Rust worker IPC and idle shutdown timer live outside the Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type * as NodeStream from "node:stream";

import * as HostProcess from "@zerocode/shared/HostProcess";
import * as Effect from "effect/Effect";

export type NativeFolderState = "git" | "plain" | "missing";

export interface NativeClassifiedFolder {
  readonly path: string;
  readonly realPath: string;
  readonly state: NativeFolderState;
  readonly ownsHistory: boolean;
}

export interface NativeScannedWorkspaceChild {
  readonly path: string;
  readonly realPath: string;
  readonly name: string;
}

export interface NativeScanWorkspaceFoldersResult {
  readonly ok: boolean;
  readonly realRoot: string;
  readonly isGitRepository: boolean;
  readonly codeWorkspaceFile: string | null;
  readonly submodules: readonly string[];
  readonly children: readonly NativeScannedWorkspaceChild[];
}

export interface NativeDiscoveredRepo {
  readonly isRepo: boolean;
  readonly gitDir: string | null;
  readonly gitCommonDir: string | null;
  readonly indexPath: string | null;
  readonly worktreeRoot: string | null;
  readonly isAtRepositoryRoot: boolean | null;
  readonly isBare: boolean;
  readonly isLinkedWorktree: boolean;
  readonly headRef: string | null;
  readonly branch: string | null;
  readonly headOid: string | null;
  readonly isUnbornHead: boolean;
  readonly upstreamRef: string | null;
  readonly hasOriginRemote: boolean;
  readonly defaultBranch: string | null;
}

export interface NativeRepoStatusMetadata {
  readonly gitDir: string;
  readonly gitCommonDir: string;
  readonly indexPath: string;
  readonly worktreeRoot: string | null;
  readonly isAtRepositoryRoot: boolean | null;
  readonly isBare: boolean;
  readonly isLinkedWorktree: boolean;
}

export interface NativeFileDiffStat {
  readonly path: string;
  readonly insertions: number;
  readonly deletions: number;
}

export interface NativeRepoStatusFastResult {
  readonly isRepo: boolean;
  readonly indexLocked: boolean;
  readonly fallbackToGit: boolean;
  readonly fallbackReason: string | null;
  readonly metadata: NativeRepoStatusMetadata | null;
  readonly branch: string | null;
  readonly headOid: string | null;
  readonly isUnbornHead: boolean;
  readonly upstreamRef: string | null;
  readonly upstreamRefExists: boolean;
  readonly hasOriginRemote: boolean;
  readonly defaultBranch: string | null;
  readonly aheadCount: number;
  readonly behindCount: number;
  readonly hasWorkingTreeChanges: boolean;
  readonly files: readonly NativeFileDiffStat[];
  readonly insertions: number;
  readonly deletions: number;
  readonly untrackedRoots: readonly string[];
}

export interface NativeRepoStatusFastOptions {
  readonly includeDivergence?: boolean;
  readonly includeUntracked?: boolean;
}

interface WorkerResponse {
  readonly id: number;
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: string;
}

interface PendingRequest {
  readonly resolve: (response: WorkerResponse) => void;
  readonly reject: (error: Error) => void;
}

const PROTOCOL_VERSION = 1;
const IDLE_SHUTDOWN_MS = 30_000;
const NEWLINE = 0x0a;

const INHERITED_GIT_REPOSITORY_SELECTORS = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
]);

function binaryName(platform: NodeJS.Platform): string {
  return platform === "win32" ? "zerocode-git-workspace.exe" : "zerocode-git-workspace";
}

function platformKey(
  platform: NodeJS.Platform,
  architecture: NodeJS.Architecture,
): string | undefined {
  if (
    (platform !== "darwin" && platform !== "linux" && platform !== "win32") ||
    (architecture !== "arm64" && architecture !== "x64")
  ) {
    return undefined;
  }
  return `${platform}-${architecture}`;
}

function rustTarget(
  platform: NodeJS.Platform,
  architecture: NodeJS.Architecture,
): string | undefined {
  if (platform === "darwin") {
    return architecture === "arm64"
      ? "aarch64-apple-darwin"
      : architecture === "x64"
        ? "x86_64-apple-darwin"
        : undefined;
  }
  if (platform === "linux") {
    return architecture === "arm64"
      ? "aarch64-unknown-linux-gnu"
      : architecture === "x64"
        ? "x86_64-unknown-linux-gnu"
        : undefined;
  }
  if (platform === "win32") {
    return architecture === "arm64"
      ? "aarch64-pc-windows-msvc"
      : architecture === "x64"
        ? "x86_64-pc-windows-msvc"
        : undefined;
  }
  return undefined;
}

function isExecutableFile(candidate: string, platform: NodeJS.Platform): boolean {
  try {
    const stat = NodeFS.statSync(candidate);
    if (!stat.isFile()) return false;
    if (platform !== "win32" && (stat.mode & 0o111) === 0) return false;
    return true;
  } catch {
    return false;
  }
}

function sanitizeWorkerEnv(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    const normalized = platform === "win32" ? key.toUpperCase() : key;
    if (INHERITED_GIT_REPOSITORY_SELECTORS.has(normalized)) continue;
    sanitized[key] = value;
  }
  return sanitized;
}

let cachedResolutionKey: string | undefined;
let cachedBinaryPath: string | null = null;

export function resolveGitWorkspaceBinaryPath(options?: {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly architecture?: NodeJS.Architecture;
}): string | null {
  const env = options?.env ?? HostProcess.Environment.defaultValue();
  const platform = options?.platform ?? HostProcess.Platform.defaultValue();
  const architecture = options?.architecture ?? HostProcess.Architecture.defaultValue();
  const disabled = env.ZEROCODE_GIT_WORKSPACE_DISABLED === "1";
  const override = env.ZEROCODE_GIT_WORKSPACE_PATH?.trim() ?? "";
  const key = `${platform}:${architecture}:${disabled ? "1" : "0"}:${override}`;
  if (cachedResolutionKey === key) return cachedBinaryPath;

  if (disabled) {
    cachedResolutionKey = key;
    cachedBinaryPath = null;
    return null;
  }

  const executable = binaryName(platform);
  const candidates: string[] = [];
  if (override.length > 0) {
    candidates.push(override);
  } else {
    const pKey = platformKey(platform, architecture);
    const target = rustTarget(platform, architecture);
    if (pKey !== undefined) {
      candidates.push(
        NodePath.resolve(import.meta.dirname, "git-workspace", pKey, executable),
        NodePath.resolve(import.meta.dirname, "git-workspace", executable),
        NodePath.resolve(import.meta.dirname, "../git-workspace", executable),
      );
    }
    const crateRoots = [
      NodePath.resolve(import.meta.dirname, "../../../../native/git-workspace"),
      NodePath.resolve(import.meta.dirname, "../../../native/git-workspace"),
    ];
    for (const root of crateRoots) {
      if (target !== undefined) {
        candidates.push(NodePath.join(root, "target", target, "release", executable));
      }
      candidates.push(
        NodePath.join(root, "target", "release", executable),
        NodePath.join(root, "target", "debug", executable),
      );
    }
  }

  const resolved = candidates.find((candidate) => isExecutableFile(candidate, platform)) ?? null;
  cachedResolutionKey = key;
  cachedBinaryPath = resolved;
  return resolved;
}

class GitWorkspaceWorker {
  readonly binaryPath: string;
  private readonly onClosed: () => void;
  private readonly child: NodeChildProcess.ChildProcessByStdio<
    NodeStream.Writable,
    NodeStream.Readable,
    null
  >;
  private readonly pending = new Map<number, PendingRequest>();
  private nextId = 1;
  private bufferedChunks: Buffer[] = [];
  private bufferedBytes = 0;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;

  constructor(binaryPath: string, onClosed: () => void) {
    this.binaryPath = binaryPath;
    this.onClosed = onClosed;
    const platform = HostProcess.Platform.defaultValue();
    this.child = NodeChildProcess.spawn(binaryPath, [], {
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
      env: sanitizeWorkerEnv(HostProcess.Environment.defaultValue(), platform),
    });

    const failAll = (reason: string) => {
      if (this.closed) return;
      this.closed = true;
      this.clearIdleTimer();
      this.onClosed();
      const error = new Error(reason);
      for (const req of this.pending.values()) req.reject(error);
      this.pending.clear();
    };

    this.child.on("error", (error) => failAll(`git-workspace error: ${error.message}`));
    this.child.on("exit", (code, signal) =>
      failAll(`git-workspace exited (code=${String(code)}, signal=${String(signal)})`),
    );
    this.child.stdin.on("error", (error) => failAll(`git-workspace stdin error: ${error.message}`));
    this.child.stdout.on("error", (error) =>
      failAll(`git-workspace stdout error: ${error.message}`),
    );
    this.child.stdout.on("data", (chunk: Buffer) => this.onStdoutData(chunk, failAll));
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private scheduleIdleIfEmpty(): void {
    if (this.pending.size > 0 || this.closed) return;
    // Allow Node/Vitest/CLI to exit immediately while idle.
    this.child.unref();
    (this.child.stdout as unknown as { unref?: () => void }).unref?.();
    (this.child.stdin as unknown as { unref?: () => void }).unref?.();
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      if (this.pending.size === 0) this.shutdown();
    }, IDLE_SHUTDOWN_MS);
    this.idleTimer.unref();
  }

  private keepAliveForActiveRequest(): void {
    this.clearIdleTimer();
    this.child.ref();
    (this.child.stdout as unknown as { ref?: () => void }).ref?.();
    (this.child.stdin as unknown as { ref?: () => void }).ref?.();
  }

  private onStdoutData(chunk: Buffer, failAll: (reason: string) => void): void {
    let offset = 0;
    while (offset < chunk.length) {
      const newlineIndex = chunk.indexOf(NEWLINE, offset);
      if (newlineIndex === -1) {
        const slice = chunk.subarray(offset);
        this.bufferedChunks.push(slice);
        this.bufferedBytes += slice.length;
        return;
      }
      let lineStr: string;
      if (this.bufferedBytes === 0) {
        lineStr = chunk.toString("utf8", offset, newlineIndex);
      } else {
        const tail = chunk.subarray(offset, newlineIndex);
        this.bufferedChunks.push(tail);
        const combined = Buffer.concat(this.bufferedChunks, this.bufferedBytes + tail.length);
        this.bufferedChunks = [];
        this.bufferedBytes = 0;
        lineStr = combined.toString("utf8");
      }
      offset = newlineIndex + 1;
      if (lineStr.length === 0) continue;

      let response: WorkerResponse;
      try {
        response = JSON.parse(lineStr) as WorkerResponse;
      } catch (error) {
        failAll(
          `git-workspace invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
        );
        this.child.kill();
        return;
      }

      const request = this.pending.get(response.id);
      if (request !== undefined) {
        this.pending.delete(response.id);
        if (response.ok) request.resolve(response);
        else request.reject(new Error(response.error ?? "git-workspace request failed"));
        this.scheduleIdleIfEmpty();
      } else if (!response.ok) {
        failAll(response.error ?? "git-workspace protocol error");
        this.child.kill();
        return;
      }
    }
  }

  request(payload: Record<string, unknown>): Promise<WorkerResponse> {
    if (this.closed) {
      return Promise.reject(new Error("git-workspace worker closed"));
    }
    const id = this.nextId++;
    this.keepAliveForActiveRequest();
    const line = `${JSON.stringify({ version: PROTOCOL_VERSION, id, ...payload })}\n`;
    return new Promise<WorkerResponse>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.child.stdin.write(line, "utf8");
      } catch (error) {
        this.pending.delete(id);
        this.scheduleIdleIfEmpty();
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  shutdown(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearIdleTimer();
    this.onClosed();
    try {
      this.child.stdin.end(
        `${JSON.stringify({ type: "shutdown", version: PROTOCOL_VERSION, id: 0 })}\n`,
        "utf8",
      );
    } catch {
      this.child.kill();
    }
    this.child.unref();
  }
}

let activeWorker: GitWorkspaceWorker | null = null;

function getWorker(): GitWorkspaceWorker | null {
  const binaryPath = resolveGitWorkspaceBinaryPath();
  if (binaryPath === null) {
    if (activeWorker !== null) {
      activeWorker.shutdown();
      activeWorker = null;
    }
    return null;
  }
  if (activeWorker !== null && activeWorker.binaryPath !== binaryPath) {
    activeWorker.shutdown();
    activeWorker = null;
  }
  if (activeWorker === null) {
    const created = new GitWorkspaceWorker(binaryPath, () => {
      if (activeWorker === created) activeWorker = null;
    });
    activeWorker = created;
  }
  return activeWorker;
}

export function stopNativeGitWorkspace(): void {
  if (activeWorker !== null) {
    activeWorker.shutdown();
    activeWorker = null;
  }
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export async function nativeClassifyFolders(
  paths: readonly string[],
): Promise<readonly NativeClassifiedFolder[] | null> {
  if (paths.length === 0) return [];
  const worker = getWorker();
  if (worker === null) return null;
  try {
    const response = await worker.request({
      type: "classifyFolders",
      paths,
    });
    if (!Array.isArray(response.result) || response.result.length !== paths.length) {
      return null;
    }
    return response.result as readonly NativeClassifiedFolder[];
  } catch {
    return null;
  }
}

export async function nativeScanWorkspaceFolders(
  root: string,
): Promise<NativeScanWorkspaceFoldersResult | null> {
  const worker = getWorker();
  if (worker === null) return null;
  try {
    const response = await worker.request({
      type: "scanWorkspaceFolders",
      root,
    });
    const result = response.result;
    if (
      !isObjectRecord(result) ||
      typeof result.ok !== "boolean" ||
      typeof result.realRoot !== "string" ||
      !Array.isArray(result.submodules) ||
      !Array.isArray(result.children)
    ) {
      return null;
    }
    return result as unknown as NativeScanWorkspaceFoldersResult;
  } catch {
    return null;
  }
}

export async function nativeDiscoverRepos(
  paths: readonly string[],
): Promise<readonly NativeDiscoveredRepo[] | null> {
  if (paths.length === 0) return [];
  const worker = getWorker();
  if (worker === null) return null;
  try {
    const response = await worker.request({
      type: "discoverRepos",
      paths,
    });
    if (!Array.isArray(response.result) || response.result.length !== paths.length) {
      return null;
    }
    return response.result as readonly NativeDiscoveredRepo[];
  } catch {
    return null;
  }
}

export async function nativeRepoStatusFast(
  cwd: string,
  options?: NativeRepoStatusFastOptions,
): Promise<NativeRepoStatusFastResult | null> {
  const worker = getWorker();
  if (worker === null) return null;
  try {
    const response = await worker.request({
      type: "repoStatusFast",
      cwd,
      includeDivergence: options?.includeDivergence !== false,
      includeUntracked: options?.includeUntracked !== false,
    });
    const result = response.result;
    if (
      !isObjectRecord(result) ||
      typeof result.isRepo !== "boolean" ||
      typeof result.indexLocked !== "boolean" ||
      typeof result.fallbackToGit !== "boolean" ||
      !Array.isArray(result.files)
    ) {
      return null;
    }
    return result as unknown as NativeRepoStatusFastResult;
  } catch {
    return null;
  }
}

export const classifyFoldersEffect = (
  paths: readonly string[],
): Effect.Effect<readonly NativeClassifiedFolder[] | null> =>
  Effect.promise(() => nativeClassifyFolders(paths));

export const scanWorkspaceFoldersEffect = (
  root: string,
): Effect.Effect<NativeScanWorkspaceFoldersResult | null> =>
  Effect.promise(() => nativeScanWorkspaceFolders(root));

export const discoverReposEffect = (
  paths: readonly string[],
): Effect.Effect<readonly NativeDiscoveredRepo[] | null> =>
  Effect.promise(() => nativeDiscoverRepos(paths));

export const repoStatusFastEffect = (
  cwd: string,
  options?: NativeRepoStatusFastOptions,
): Effect.Effect<NativeRepoStatusFastResult | null> =>
  Effect.promise(() => nativeRepoStatusFast(cwd, options));
