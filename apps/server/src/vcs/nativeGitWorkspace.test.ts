// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  classifyFoldersEffect,
  discoverReposEffect,
  nativeClassifyFolders,
  nativeDiscoverRepos,
  nativeRepoStatusFast,
  nativeScanWorkspaceFolders,
  repoStatusFastEffect,
  resolveGitWorkspaceBinaryPath,
  scanWorkspaceFoldersEffect,
  stopNativeGitWorkspace,
} from "./nativeGitWorkspace.ts";

let rootDir: string;
let savedDisabledEnv: string | undefined;
let savedPathOverrideEnv: string | undefined;

function runGit(cwd: string, args: readonly string[]): string {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "ZeroCode Test",
    GIT_AUTHOR_EMAIL: "test@zerocode.dev",
    GIT_COMMITTER_NAME: "ZeroCode Test",
    GIT_COMMITTER_EMAIL: "test@zerocode.dev",
  };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_COMMON_DIR;
  delete env.GIT_INDEX_FILE;
  delete env.GIT_OBJECT_DIRECTORY;
  delete env.GIT_ALTERNATE_OBJECT_DIRECTORIES;

  const result = NodeChildProcess.execFileSync("git", args, {
    cwd,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return result.trim();
}

function assertNoWindowsVerbatimPrefix(value: string | null | undefined): void {
  if (value === null || value === undefined) return;
  expect(value.startsWith("\\\\?\\")).toBe(false);
}

beforeEach(async () => {
  savedDisabledEnv = process.env.ZEROCODE_GIT_WORKSPACE_DISABLED;
  savedPathOverrideEnv = process.env.ZEROCODE_GIT_WORKSPACE_PATH;
  delete process.env.ZEROCODE_GIT_WORKSPACE_DISABLED;
  delete process.env.ZEROCODE_GIT_WORKSPACE_PATH;
  rootDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "zerocode-native-git-ws-"));
});

afterEach(async () => {
  stopNativeGitWorkspace();
  if (savedDisabledEnv === undefined) {
    delete process.env.ZEROCODE_GIT_WORKSPACE_DISABLED;
  } else {
    process.env.ZEROCODE_GIT_WORKSPACE_DISABLED = savedDisabledEnv;
  }
  if (savedPathOverrideEnv === undefined) {
    delete process.env.ZEROCODE_GIT_WORKSPACE_PATH;
  } else {
    process.env.ZEROCODE_GIT_WORKSPACE_PATH = savedPathOverrideEnv;
  }
  await NodeFSP.rm(rootDir, { recursive: true, force: true });
});

describe("nativeGitWorkspace", () => {
  it("resolves the compiled Rust binary and respects ZEROCODE_GIT_WORKSPACE_DISABLED=1", async () => {
    const resolved = resolveGitWorkspaceBinaryPath();
    expect(resolved).not.toBeNull();
    expect(resolved).toMatch(/zerocode-git-workspace(\.exe)?$/);

    process.env.ZEROCODE_GIT_WORKSPACE_DISABLED = "1";
    expect(resolveGitWorkspaceBinaryPath()).toBeNull();
    expect(await nativeClassifyFolders([rootDir])).toBeNull();
    expect(await nativeScanWorkspaceFolders(rootDir)).toBeNull();
    expect(await nativeDiscoverRepos([rootDir])).toBeNull();
    expect(await nativeRepoStatusFast(rootDir)).toBeNull();
  });

  it("answers again after it stopped for being idle", async () => {
    runGit(rootDir, ["init", "-b", "main"]);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      expect((await nativeDiscoverRepos([rootDir]))?.[0]?.branch).toBe("main");
      vi.advanceTimersByTime(30_000);
      expect((await nativeDiscoverRepos([rootDir]))?.[0]?.branch).toBe("main");
    } finally {
      vi.useRealTimers();
    }
  });

  it.effect(
    "classifies git repos, linked worktrees, plain folders, and missing folders accurately",
    () =>
      Effect.gen(function* () {
        const mainRepo = NodePath.join(rootDir, "main-repo");
        const linkedWorktree = NodePath.join(rootDir, "linked-wt");
        const plainDir = NodePath.join(rootDir, "plain-dir");
        const missingDir = NodePath.join(rootDir, "does-not-exist");

        yield* Effect.promise(() => NodeFSP.mkdir(mainRepo, { recursive: true }));
        yield* Effect.promise(() => NodeFSP.mkdir(plainDir, { recursive: true }));
        runGit(mainRepo, ["init", "-b", "main"]);
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(mainRepo, "README.md"), "hello\n"),
        );
        runGit(mainRepo, ["add", "."]);
        runGit(mainRepo, ["commit", "-m", "initial"]);
        runGit(mainRepo, ["worktree", "add", "-b", "wt-branch", linkedWorktree]);

        const result = yield* classifyFoldersEffect([
          mainRepo,
          linkedWorktree,
          plainDir,
          missingDir,
        ]);
        expect(result).not.toBeNull();
        expect(result).toHaveLength(4);

        const [mainInfo, wtInfo, plainInfo, missingInfo] = result!;
        expect(mainInfo).toEqual({
          path: mainRepo,
          realPath: yield* Effect.promise(() => NodeFSP.realpath(mainRepo)),
          state: "git",
          ownsHistory: true,
        });
        expect(wtInfo).toEqual({
          path: linkedWorktree,
          realPath: yield* Effect.promise(() => NodeFSP.realpath(linkedWorktree)),
          state: "git",
          ownsHistory: false,
        });
        expect(plainInfo).toEqual({
          path: plainDir,
          realPath: yield* Effect.promise(() => NodeFSP.realpath(plainDir)),
          state: "plain",
          ownsHistory: false,
        });
        expect(missingInfo).toEqual({
          path: missingDir,
          realPath: missingDir,
          state: "missing",
          ownsHistory: false,
        });
        for (const entry of result!) {
          assertNoWindowsVerbatimPrefix(entry.realPath);
        }

        expect(yield* Effect.promise(() => nativeClassifyFolders([]))).toEqual([]);
      }),
  );

  it.effect(
    "scans 1-level and 2-level child repos, skips worktrees/hidden/node_modules, and parses .gitmodules",
    () =>
      Effect.gen(function* () {
        const ws = NodePath.join(rootDir, "super-workspace");
        const topRepo = NodePath.join(ws, "alpha-repo");
        const linkedWt = NodePath.join(ws, "alpha-wt");
        const nestedRepo = NodePath.join(ws, "packages", "beta-repo");
        const hiddenRepo = NodePath.join(ws, ".hidden-repo");
        const nodeModulesRepo = NodePath.join(ws, "node_modules", "dep-repo");

        yield* Effect.promise(() => NodeFSP.mkdir(topRepo, { recursive: true }));
        yield* Effect.promise(() => NodeFSP.mkdir(nestedRepo, { recursive: true }));
        yield* Effect.promise(() => NodeFSP.mkdir(hiddenRepo, { recursive: true }));
        yield* Effect.promise(() => NodeFSP.mkdir(nodeModulesRepo, { recursive: true }));

        runGit(topRepo, ["init", "-b", "main"]);
        yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(topRepo, "a.txt"), "a\n"));
        runGit(topRepo, ["add", "."]);
        runGit(topRepo, ["commit", "-m", "init"]);
        runGit(topRepo, ["worktree", "add", "-b", "wt", linkedWt]);

        runGit(nestedRepo, ["init", "-b", "main"]);
        runGit(hiddenRepo, ["init", "-b", "main"]);
        runGit(nodeModulesRepo, ["init", "-b", "main"]);

        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(ws, "multi.code-workspace"), '{"folders":[]}'),
        );
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            NodePath.join(ws, ".gitmodules"),
            '[submodule "vendor"]\n\tpath = "vendor\\sub/"\n',
          ),
        );

        const scan = yield* scanWorkspaceFoldersEffect(ws);
        expect(scan).not.toBeNull();
        expect(scan!.ok).toBe(true);
        expect(scan!.realRoot).toBe(yield* Effect.promise(() => NodeFSP.realpath(ws)));
        assertNoWindowsVerbatimPrefix(scan!.realRoot);
        expect(scan!.isGitRepository).toBe(false);
        expect(scan!.codeWorkspaceFile).toBe("multi.code-workspace");
        expect(scan!.submodules).toEqual(["vendor/sub"]);
        expect(scan!.children.map((c) => c.name)).toEqual(["alpha-repo", "beta-repo"]);
        expect(scan!.children[0]?.realPath).toBe(
          yield* Effect.promise(() => NodeFSP.realpath(topRepo)),
        );
        expect(scan!.children[1]?.realPath).toBe(
          yield* Effect.promise(() => NodeFSP.realpath(nestedRepo)),
        );

        const missingScan = yield* Effect.promise(() =>
          nativeScanWorkspaceFolders(NodePath.join(rootDir, "missing-ws")),
        );
        expect(missingScan).not.toBeNull();
        expect(missingScan!.ok).toBe(false);
      }),
  );

  it.effect(
    "batch-discovers 8 repos in parallel alongside subdirs, linked worktrees, bare repos, and non-repos",
    () =>
      Effect.gen(function* () {
        const repoPaths: string[] = [];
        for (let index = 0; index < 8; index += 1) {
          const repoPath = NodePath.join(rootDir, `repo-${index}`);
          yield* Effect.promise(() => NodeFSP.mkdir(repoPath, { recursive: true }));
          runGit(repoPath, ["init", "-b", `branch-${index}`]);
          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(repoPath, "file.txt"), `repo ${index}\n`),
          );
          runGit(repoPath, ["add", "."]);
          runGit(repoPath, ["commit", "-m", `init ${index}`]);
          repoPaths.push(repoPath);
        }

        const subdir = NodePath.join(repoPaths[0]!, "nested", "sub");
        yield* Effect.promise(() => NodeFSP.mkdir(subdir, { recursive: true }));

        const linkedWt = NodePath.join(rootDir, "repo-0-wt");
        runGit(repoPaths[0]!, ["worktree", "add", "-b", "linked-branch", linkedWt]);

        const unbornRepo = NodePath.join(rootDir, "unborn-repo");
        yield* Effect.promise(() => NodeFSP.mkdir(unbornRepo, { recursive: true }));
        runGit(unbornRepo, ["init", "-b", "develop"]);

        const bareRepo = NodePath.join(rootDir, "bare.git");
        runGit(rootDir, ["init", "--bare", bareRepo]);

        const nonRepo = NodePath.join(rootDir, "plain-folder");
        yield* Effect.promise(() => NodeFSP.mkdir(nonRepo, { recursive: true }));

        const batch = [...repoPaths, subdir, linkedWt, unbornRepo, bareRepo, nonRepo];
        const discovered = yield* discoverReposEffect(batch);
        expect(discovered).not.toBeNull();
        expect(discovered).toHaveLength(batch.length);

        for (let index = 0; index < 8; index += 1) {
          const item = discovered![index]!;
          expect(item.isRepo).toBe(true);
          expect(item.isBare).toBe(false);
          expect(item.isLinkedWorktree).toBe(false);
          expect(item.isAtRepositoryRoot).toBe(true);
          expect(item.headRef).toBe(`refs/heads/branch-${index}`);
          expect(item.branch).toBe(`branch-${index}`);
          expect(item.isUnbornHead).toBe(false);
          expect(item.headOid).toMatch(/^[0-9a-f]{40}$/);
          expect(item.worktreeRoot).toBe(
            yield* Effect.promise(() => NodeFSP.realpath(repoPaths[index]!)),
          );
          assertNoWindowsVerbatimPrefix(item.gitDir);
          assertNoWindowsVerbatimPrefix(item.gitCommonDir);
          assertNoWindowsVerbatimPrefix(item.indexPath);
          assertNoWindowsVerbatimPrefix(item.worktreeRoot);
        }

        const subItem = discovered![8]!;
        expect(subItem.isRepo).toBe(true);
        expect(subItem.isAtRepositoryRoot).toBe(false);
        expect(subItem.worktreeRoot).toBe(
          yield* Effect.promise(() => NodeFSP.realpath(repoPaths[0]!)),
        );

        const wtItem = discovered![9]!;
        expect(wtItem.isRepo).toBe(true);
        expect(wtItem.isLinkedWorktree).toBe(true);
        expect(wtItem.branch).toBe("linked-branch");
        expect(wtItem.gitCommonDir).toBe(discovered![0]!.gitCommonDir);
        expect(wtItem.gitDir).not.toBe(discovered![0]!.gitDir);
        expect(wtItem.indexPath).not.toBe(discovered![0]!.indexPath);

        const unbornItem = discovered![10]!;
        expect(unbornItem.isRepo).toBe(true);
        expect(unbornItem.isUnbornHead).toBe(true);
        expect(unbornItem.headRef).toBe("refs/heads/develop");
        expect(unbornItem.branch).toBe("develop");
        expect(unbornItem.headOid).toBeNull();

        const bareItem = discovered![11]!;
        expect(bareItem.isRepo).toBe(true);
        expect(bareItem.isBare).toBe(true);
        expect(bareItem.worktreeRoot).toBeNull();
        expect(bareItem.isAtRepositoryRoot).toBeNull();

        const plainItem = discovered![12]!;
        expect(plainItem.isRepo).toBe(false);
        expect(plainItem.gitDir).toBeNull();
      }),
  );

  it.effect(
    "reports fast status across clean, dirty, untracked, .gitignore, detached, unborn, upstream divergence, .gitmodules, and index.lock",
    () =>
      Effect.gen(function* () {
        const nonRepo = NodePath.join(rootDir, "not-git");
        yield* Effect.promise(() => NodeFSP.mkdir(nonRepo, { recursive: true }));
        const nonRepoStatus = yield* Effect.promise(() => nativeRepoStatusFast(nonRepo));
        expect(nonRepoStatus).not.toBeNull();
        expect(nonRepoStatus!.isRepo).toBe(false);
        expect(nonRepoStatus!.fallbackToGit).toBe(false);

        // Unborn repository
        const unborn = NodePath.join(rootDir, "unborn");
        yield* Effect.promise(() => NodeFSP.mkdir(unborn, { recursive: true }));
        runGit(unborn, ["init", "-b", "main"]);
        const unbornStatus = yield* Effect.promise(() => nativeRepoStatusFast(unborn));
        expect(unbornStatus).not.toBeNull();
        expect(unbornStatus!.isRepo).toBe(true);
        expect(unbornStatus!.fallbackToGit).toBe(false);
        expect(unbornStatus!.branch).toBe("main");
        expect(unbornStatus!.headOid).toBeNull();
        expect(unbornStatus!.isUnbornHead).toBe(true);
        expect(unbornStatus!.hasWorkingTreeChanges).toBe(false);

        // Remote + local repo with divergence
        const remoteBare = NodePath.join(rootDir, "origin.git");
        const localRepo = NodePath.join(rootDir, "local");
        const peerRepo = NodePath.join(rootDir, "peer");
        runGit(rootDir, ["init", "--bare", remoteBare]);
        runGit(rootDir, ["clone", remoteBare, localRepo]);
        runGit(localRepo, ["checkout", "-B", "main"]);
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(localRepo, ".gitignore"), "build/\n*.tmp\n"),
        );
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(localRepo, "src.ts"), "const a = 1;\nconst b = 2;\n"),
        );
        runGit(localRepo, ["add", "."]);
        runGit(localRepo, ["commit", "-m", "initial"]);
        runGit(localRepo, ["push", "-u", "origin", "main"]);
        runGit(remoteBare, ["symbolic-ref", "HEAD", "refs/heads/main"]);
        runGit(localRepo, ["remote", "set-head", "origin", "main"]);

        // Peer pushes 2 commits ahead of local
        runGit(rootDir, ["clone", remoteBare, peerRepo]);
        runGit(peerRepo, ["checkout", "main"]);
        yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(peerRepo, "p1.txt"), "1\n"));
        runGit(peerRepo, ["add", "."]);
        runGit(peerRepo, ["commit", "-m", "peer 1"]);
        yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(peerRepo, "p2.txt"), "2\n"));
        runGit(peerRepo, ["add", "."]);
        runGit(peerRepo, ["commit", "-m", "peer 2"]);
        runGit(peerRepo, ["push", "origin", "main"]);

        // Local makes 1 commit ahead and fetches
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(localRepo, "local1.txt"), "local\n"),
        );
        runGit(localRepo, ["add", "."]);
        runGit(localRepo, ["commit", "-m", "local 1"]);
        runGit(localRepo, ["fetch", "origin"]);

        // Ignored files must not mark repo dirty
        yield* Effect.promise(() =>
          NodeFSP.mkdir(NodePath.join(localRepo, "build"), { recursive: true }),
        );
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(localRepo, "build", "out.js"), "ignored\n"),
        );
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(localRepo, "scratch.tmp"), "ignored\n"),
        );

        const cleanStatus = yield* repoStatusFastEffect(localRepo);
        expect(cleanStatus).not.toBeNull();
        expect(cleanStatus!.isRepo).toBe(true);
        expect(cleanStatus!.indexLocked).toBe(false);
        expect(cleanStatus!.fallbackToGit).toBe(false);
        expect(cleanStatus!.branch).toBe("main");
        expect(cleanStatus!.upstreamRef).toBe("origin/main");
        expect(cleanStatus!.upstreamRefExists).toBe(true);
        expect(cleanStatus!.hasOriginRemote).toBe(true);
        expect(cleanStatus!.defaultBranch).toBe("main");
        expect(cleanStatus!.aheadCount).toBe(1);
        expect(cleanStatus!.behindCount).toBe(2);
        expect(cleanStatus!.hasWorkingTreeChanges).toBe(false);
        expect(cleanStatus!.files).toEqual([]);

        // Dirty edits + untracked file + collapsed untracked directory
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            NodePath.join(localRepo, "src.ts"),
            "const a = 1;\nconst b = 20;\nconst c = 3;\n",
          ),
        );
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(localRepo, "notes.txt"), "todo\n"),
        );
        yield* Effect.promise(() =>
          NodeFSP.mkdir(NodePath.join(localRepo, "extra"), { recursive: true }),
        );
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(localRepo, "extra", "nested.txt"), "hi\n"),
        );

        const [dirtyWithUntracked, dirtyNoUntracked, noDiv] = yield* Effect.promise(() =>
          Promise.all([
            nativeRepoStatusFast(localRepo, { includeDivergence: true, includeUntracked: true }),
            nativeRepoStatusFast(localRepo, { includeDivergence: true, includeUntracked: false }),
            nativeRepoStatusFast(localRepo, { includeDivergence: false, includeUntracked: true }),
          ]),
        );

        expect(dirtyWithUntracked!.fallbackToGit).toBe(false);
        expect(dirtyWithUntracked!.hasWorkingTreeChanges).toBe(true);
        expect(dirtyWithUntracked!.insertions).toBe(2);
        expect(dirtyWithUntracked!.deletions).toBe(1);
        expect(dirtyWithUntracked!.files).toEqual([
          { path: "extra/", insertions: 0, deletions: 0 },
          { path: "notes.txt", insertions: 0, deletions: 0 },
          { path: "src.ts", insertions: 2, deletions: 1 },
        ]);
        expect(dirtyWithUntracked!.untrackedRoots).toEqual(["extra/", "notes.txt"]);

        expect(dirtyNoUntracked!.files).toEqual([{ path: "src.ts", insertions: 2, deletions: 1 }]);
        expect(dirtyNoUntracked!.untrackedRoots).toEqual([]);

        expect(noDiv!.aheadCount).toBe(0);
        expect(noDiv!.behindCount).toBe(0);

        // .gitmodules triggers conservative fallback
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            NodePath.join(localRepo, ".gitmodules"),
            '[submodule "sub"]\n\tpath = sub\n',
          ),
        );
        const submoduleFallback = yield* Effect.promise(() => nativeRepoStatusFast(localRepo));
        expect(submoduleFallback!.isRepo).toBe(true);
        expect(submoduleFallback!.fallbackToGit).toBe(true);
        expect(submoduleFallback!.fallbackReason).toBe("submodules");
        expect(submoduleFallback!.metadata).not.toBeNull();
        yield* Effect.promise(() => NodeFSP.rm(NodePath.join(localRepo, ".gitmodules")));

        // .gitattributes filter=lfs triggers conservative fallback
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            NodePath.join(localRepo, ".gitattributes"),
            "*.bin filter=lfs diff=lfs merge=lfs -text\n",
          ),
        );
        const lfsFallback = yield* Effect.promise(() => nativeRepoStatusFast(localRepo));
        expect(lfsFallback!.isRepo).toBe(true);
        expect(lfsFallback!.fallbackToGit).toBe(true);
        expect(lfsFallback!.fallbackReason).toBe("gitattributes-filter");
        yield* Effect.promise(() => NodeFSP.rm(NodePath.join(localRepo, ".gitattributes")));

        // index.lock detection
        const lockPath = `${cleanStatus!.metadata!.indexPath}.lock`;
        yield* Effect.promise(() => NodeFSP.writeFile(lockPath, ""));
        const lockedStatus = yield* Effect.promise(() => nativeRepoStatusFast(localRepo));
        expect(lockedStatus!.isRepo).toBe(true);
        expect(lockedStatus!.indexLocked).toBe(true);
        expect(lockedStatus!.fallbackToGit).toBe(false);
        yield* Effect.promise(() => NodeFSP.rm(lockPath));

        // Detached HEAD + worker clean restart after explicit shutdown
        stopNativeGitWorkspace();
        const headSha = runGit(localRepo, ["rev-parse", "HEAD"]);
        runGit(localRepo, ["checkout", "--force", "--detach", headSha]);
        const detachedStatus = yield* Effect.promise(() =>
          nativeRepoStatusFast(localRepo, { includeUntracked: false }),
        );
        expect(detachedStatus!.isRepo).toBe(true);
        expect(detachedStatus!.fallbackToGit).toBe(false);
        expect(detachedStatus!.branch).toBeNull();
        expect(detachedStatus!.headOid).toBe(headSha);
        expect(detachedStatus!.isUnbornHead).toBe(false);
        expect(detachedStatus!.upstreamRef).toBeNull();
      }),
  );
});
