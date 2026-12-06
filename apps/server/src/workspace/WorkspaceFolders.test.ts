import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId, type ProjectTrackedFolder } from "@zerocode/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as HostProcess from "@zerocode/shared/HostProcess";
import { symlinksSupported } from "@zerocode/shared/testing/symlinks";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  resolveGitWorkspaceBinaryPath,
  stopNativeGitWorkspace,
} from "../vcs/nativeGitWorkspace.ts";
import * as TaskFolderStore from "./TaskFolderStore.ts";
import * as WorkspaceFolders from "./WorkspaceFolders.ts";

const projectId = ProjectId.make("project:workspace-folders");

const layerFor = (project?: {
  readonly workspaceRoot: string;
  readonly trackedFolders: ReadonlyArray<ProjectTrackedFolder>;
}) =>
  WorkspaceFolders.layer.pipe(
    Layer.provide(
      Layer.mock(ProjectStore.ProjectStoreV2)({
        get: () =>
          project === undefined
            ? Effect.succeedNone
            : Effect.succeedSome({
                projectId,
                title: "Project",
                hasCustomTitle: false,
                defaultModelSelection: null,
                defaultThreadEnvMode: null,
                autoPull: false,
                faviconPath: null,
                projectIcon: null,
                scripts: [],
                pinnedAt: null,
                archivedAt: null,
                createdAt: "2026-06-21T00:00:00.000Z",
                updatedAt: "2026-06-21T00:00:00.000Z",
                deletedAt: null,
                ...project,
              }),
      }),
    ),
    Layer.provideMerge(TaskFolderStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory))),
  );

// Resolved, so a symlinked temp directory does not show up as a second spelling of each path.
const makeTempDir = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.realPath(
    yield* fileSystem.makeTempDirectoryScoped({ prefix: "zerocode-workspace-folders-" }),
  );
});

it.layer(NodeServices.layer)("WorkspaceFolders", (it) => {
  it.effect("scans child repositories and the folders a code-workspace file lists", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmp = yield* makeTempDir;
      const root = path.join(tmp, "wrapper");
      const outside = path.join(tmp, "outside");
      // Labels are cut at 128 UTF-16 units; an emoji across the cut is left out whole.
      const cut = `${"a".repeat(127)}🚀`;
      const fits = `${"b".repeat(126)}🚀`;
      const padded = `${" ".repeat(127)}🚀`;
      for (const folder of [
        ".git",
        `${cut}/.git`,
        `${fits}/.git`,
        `${padded}/.git`,
        "api/.git",
        "web/.git",
        "sub/.git",
        "notes",
        "src/svc/.git",
        "tree",
        ".hidden/.git",
        "node_modules/.git",
        "../outside/.git",
      ]) {
        yield* fileSystem.makeDirectory(path.join(root, folder), { recursive: true });
      }
      yield* fileSystem.symlink(outside, path.join(root, "linked"));
      yield* fileSystem.symlink(root, path.join(root, "self"));
      // A worktree of `api`: its history is that repository's.
      yield* fileSystem.writeFileString(
        path.join(root, "tree", ".git"),
        `gitdir: ${path.join(root, "api", ".git", "worktrees", "tree")}\n`,
      );
      yield* fileSystem.writeFileString(
        path.join(root, ".gitmodules"),
        '[submodule "sub"]\n\tpath = sub\n\turl = https://example.test/sub.git\n',
      );
      yield* fileSystem.writeFileString(
        path.join(root, "team.code-workspace"),
        `{
          // Editors write comments and trailing commas here.
          "folders": [
            // Entries that lead nowhere take none of the room the real ones need.
            ${Array.from({ length: 130 }, (_, index) => `{ "path": "gone-${index}" },`).join("")}
            { "path": "api", "name": "API" },
            { "path": "notes" },
            { "path": "../outside" },
            { "path": "gone" },
            { "path": "." },
          ],
        }`,
      );

      const workspaceFolders = yield* WorkspaceFolders.WorkspaceFolders;
      assert.deepEqual(yield* workspaceFolders.scan({ workspaceRoot: `${root}${path.sep}` }), {
        workspaceRoot: root,
        isGitRepository: true,
        codeWorkspaceFile: path.join(root, "team.code-workspace"),
        folders: [
          {
            path: path.join(root, "api"),
            name: "API",
            isGitRepository: true,
            source: "code-workspace",
          },
          {
            path: path.join(root, "notes"),
            name: "notes",
            isGitRepository: false,
            source: "code-workspace",
          },
          { path: outside, name: "outside", isGitRepository: true, source: "code-workspace" },
          { path: path.join(root, padded), name: "🚀", isGitRepository: true, source: "child" },
          {
            path: path.join(root, cut),
            name: "a".repeat(127),
            isGitRepository: true,
            source: "child",
          },
          { path: path.join(root, fits), name: fits, isGitRepository: true, source: "child" },
          // One level below a plain folder is looked into.
          {
            path: path.join(root, "src", "svc"),
            name: "svc",
            isGitRepository: true,
            source: "child",
          },
          { path: path.join(root, "web"), name: "web", isGitRepository: true, source: "child" },
        ],
      });
      assert.equal(
        (yield* workspaceFolders.scan({ workspaceRoot: path.join(root, "gone") }).pipe(Effect.flip))
          ._tag,
        "WorkspaceFoldersError",
      );
    }).pipe(Effect.provide(layerFor())),
  );

  it.effect("finds the repositories inside a project folder from disk each time", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmp = yield* makeTempDir;
      const workspaceRoot = path.join(tmp, "wrapper");
      const outside = path.join(tmp, "outside");
      const repository = (name: string) => path.join(workspaceRoot, "src", name);
      for (const folder of ["src/api/.git", "src/notes", "docs/.git", "vendor/big/.git", "tree"]) {
        yield* fileSystem.makeDirectory(path.join(workspaceRoot, folder), { recursive: true });
      }
      // A worktree of `docs` follows that repository, even when a workspace file lists it.
      yield* fileSystem.writeFileString(
        path.join(workspaceRoot, "tree", ".git"),
        `gitdir: ${path.join(workspaceRoot, "docs", ".git", "worktrees", "tree")}\n`,
      );
      yield* fileSystem.writeFileString(
        path.join(workspaceRoot, "team.code-workspace"),
        JSON.stringify({ folders: [{ path: "tree" }] }),
      );
      yield* fileSystem.makeDirectory(path.join(outside, ".git"), { recursive: true });
      // A link to a repository elsewhere is not inside the project.
      yield* fileSystem.symlink(outside, path.join(workspaceRoot, "linked"));
      yield* fileSystem.writeFileString(
        path.join(workspaceRoot, "zerocode.json"),
        JSON.stringify({ ignoreRepositories: ["vendor/big"] }),
      );
      // The stored list is only trusted for what someone added.
      const trackedFolders = [
        { path: path.join(workspaceRoot, "gone"), name: "gone", discovered: true },
        { path: outside, name: "Outside" },
      ];

      yield* Effect.gen(function* () {
        const workspaceFolders = yield* WorkspaceFolders.WorkspaceFolders;
        const listed = Effect.map(workspaceFolders.list({ projectId }), ({ folders }) =>
          folders.map((folder) => [folder.name, folder.path]),
        );
        assert.deepEqual(yield* listed, [
          ["docs", path.join(workspaceRoot, "docs")],
          ["api", repository("api")],
          ["Outside", outside],
        ]);
        yield* fileSystem.makeDirectory(path.join(repository("web"), ".git"), { recursive: true });
        yield* fileSystem.remove(repository("api"), { recursive: true });
        assert.deepEqual(yield* listed, [
          ["docs", path.join(workspaceRoot, "docs")],
          ["web", repository("web")],
          ["Outside", outside],
        ]);
      }).pipe(Effect.provide(layerFor({ workspaceRoot, trackedFolders })));
    }),
  );

  it.effect("does not walk a project's folders when zerocode.json ignores the whole project", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* makeTempDir;
      for (const folder of ["api/.git", "src/web/.git", "notes"]) {
        yield* fileSystem.makeDirectory(path.join(workspaceRoot, folder), { recursive: true });
      }
      yield* fileSystem.writeFileString(
        path.join(workspaceRoot, "zerocode.json"),
        JSON.stringify({ ignoreRepositories: ["."] }),
      );
      const probed: Array<string> = [];
      const counting = FileSystem.FileSystem.of({
        ...fileSystem,
        readDirectory: (target, options) => {
          probed.push(target);
          return fileSystem.readDirectory(target, options);
        },
        stat: (target) => {
          probed.push(target);
          return fileSystem.stat(target);
        },
      });

      const found = yield* WorkspaceFolders.discoverFolders(workspaceRoot).pipe(
        Effect.provideService(FileSystem.FileSystem, counting),
      );

      assert.deepEqual(found, []);
      assert.deepEqual(
        probed.filter((target) => target !== workspaceRoot),
        [],
      );
    }),
  );

  it.effect("keeps the folders someone added when a project holds more than fit", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmp = yield* makeTempDir;
      const workspaceRoot = path.join(tmp, "wrapper");
      const outside = path.join(tmp, "outside");
      const longName = "r".repeat(200);
      yield* Effect.forEach(
        [longName, ...Array.from({ length: 130 }, (_, index) => `s${index}`)],
        (name) =>
          fileSystem.makeDirectory(path.join(workspaceRoot, "src", name, ".git"), {
            recursive: true,
          }),
        { discard: true },
      );
      yield* fileSystem.makeDirectory(outside, { recursive: true });

      yield* Effect.gen(function* () {
        const workspaceFolders = yield* WorkspaceFolders.WorkspaceFolders;
        const { folders } = yield* workspaceFolders.list({ projectId });
        assert.equal(folders.length, 128);
        assert.deepEqual(
          [folders[0]!.name, folders[0]!.path],
          ["r".repeat(128), path.join(workspaceRoot, "src", longName)],
        );
        assert.deepEqual([folders.at(-1)!.name, folders.at(-1)!.path], ["Outside", outside]);
      }).pipe(
        Effect.provide(
          layerFor({ workspaceRoot, trackedFolders: [{ path: outside, name: "Outside" }] }),
        ),
      );
    }),
  );

  it.effect("reports each tracked folder's state and grants a thread the ones outside", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmp = yield* makeTempDir;
      const workspaceRoot = path.join(tmp, "app");
      const folder = (name: string, ...segments: ReadonlyArray<string>) => ({
        name,
        path: path.join(tmp, ...segments),
      });
      const inside = folder("web", "app", "packages", "web");
      const repository = folder("api", "api");
      const missing = folder("gone", "gone");
      const linked = folder("shared", "app", "linked");
      const shared = path.join(tmp, "shared");
      const worktree = path.join(tmp, "tree");
      // `lib` is checked out with a submodule of its own; `docs` was never initialized. A path
      // listed twice is one submodule.
      // `ext` is a symlink out of the repository, so what it leads to is no submodule of it.
      const gitmodules =
        '[submodule "lib"]\n\tpath = vendor/lib\n[submodule "docs"]\n\tpath = docs\n[submodule "again"]\n\tpath = vendor/lib\n[submodule "out"]\n\tpath = ext/x\n';
      for (const root of [workspaceRoot, worktree]) {
        yield* fileSystem.makeDirectory(path.join(root, "vendor", "lib", "deep", ".git"), {
          recursive: true,
        });
        yield* fileSystem.makeDirectory(path.join(root, "docs"), { recursive: true });
        yield* fileSystem.writeFileString(path.join(root, "vendor", "lib", ".git"), "gitdir: x\n");
        yield* fileSystem.writeFileString(path.join(root, ".gitmodules"), gitmodules);
        yield* fileSystem.writeFileString(
          path.join(root, "vendor", "lib", ".gitmodules"),
          '[submodule "deep"]\n\tpath = deep\n',
        );
      }
      for (const directory of [inside.path, path.join(repository.path, ".git"), shared]) {
        yield* fileSystem.makeDirectory(directory, { recursive: true });
      }
      yield* fileSystem.symlink(shared, linked.path);
      yield* fileSystem.makeDirectory(path.join(tmp, "elsewhere", "x", ".git"), {
        recursive: true,
      });
      yield* fileSystem.symlink(path.join(tmp, "elsewhere"), path.join(workspaceRoot, "ext"));

      yield* Effect.gen(function* () {
        const workspaceFolders = yield* WorkspaceFolders.WorkspaceFolders;
        assert.deepEqual(yield* workspaceFolders.list({ projectId }), {
          folders: [
            { ...inside, state: "plain" },
            { ...repository, state: "git" },
            { ...missing, state: "missing" },
            { ...linked, state: "plain" },
          ],
        });
        assert.deepEqual(yield* workspaceFolders.forThread({ projectId, worktreePath: null }), {
          folders: [
            { ...inside, isGitRepository: false },
            { ...repository, isGitRepository: true },
            { ...linked, isGitRepository: false },
          ],
          // A symlink inside the project folder still leads outside it.
          extraRoots: [repository.path, linked.path, shared],
        });
        assert.deepEqual(yield* workspaceFolders.forThread({ projectId, worktreePath: worktree }), {
          folders: [],
          extraRoots: [],
        });
        const { folders } = yield* workspaceFolders.forThread({ projectId, worktreePath: null });
        assert.deepEqual(
          yield* workspaceFolders.submodules({ projectId, worktreePath: null, folders }),
          [
            { name: "lib", path: path.join(workspaceRoot, "vendor", "lib"), isGitRepository: true },
            {
              name: "deep",
              path: path.join(workspaceRoot, "vendor", "lib", "deep"),
              isGitRepository: true,
            },
          ],
        );
        // A worktree reaches its own submodules, named by where the project folder has them.
        assert.deepEqual(
          yield* workspaceFolders.submodules({ projectId, worktreePath: worktree, folders: [] }),
          [
            {
              name: "lib",
              path: path.join(worktree, "vendor", "lib"),
              isGitRepository: true,
              repositoryPath: path.join(workspaceRoot, "vendor", "lib"),
            },
            {
              name: "deep",
              path: path.join(worktree, "vendor", "lib", "deep"),
              isGitRepository: true,
              repositoryPath: path.join(workspaceRoot, "vendor", "lib", "deep"),
            },
          ],
        );
      }).pipe(
        Effect.provide(
          layerFor({ workspaceRoot, trackedFolders: [inside, repository, missing, linked] }),
        ),
      );
    }),
  );
  it.effect("gives a task folder thread its worktrees, never the checkouts they came from", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmp = yield* makeTempDir;
      const ctx = path.join(tmp, "x", "ctx");
      const app = path.join(tmp, "x", "app");
      const lib = path.join(ctx, "vendor", "lib");
      // The worktrees directory is reached through a symlink, as on a machine that moved it.
      const realWorktrees = path.join(tmp, "disk", "worktrees");
      const worktrees = path.join(tmp, "worktrees");
      const taskRoot = path.join(worktrees, "x", "feature-0123");
      for (const directory of [
        lib,
        app,
        path.join(realWorktrees, "x", "feature-0123", "ctx", "vendor", "lib"),
        path.join(realWorktrees, "x", "feature-0123", "app"),
        path.join(realWorktrees, "x", "single"),
      ]) {
        yield* fileSystem.makeDirectory(directory, { recursive: true });
      }
      yield* fileSystem.symlink(realWorktrees, worktrees);
      const trackedFolders = [
        { name: "app", path: app },
        { name: "lib", path: lib },
      ];

      yield* Effect.gen(function* () {
        const taskFolders = yield* TaskFolderStore.TaskFolderStore;
        const workspaceFolders = yield* WorkspaceFolders.WorkspaceFolders;
        const taskFolder = {
          root: taskRoot,
          projectId,
          projectRoot: ctx,
          anchor: path.join(tmp, "x"),
          projectPath: path.join(taskRoot, "ctx"),
          projectIsWorktree: true,
          repositories: [
            { repositoryPath: app, worktreePath: path.join(taskRoot, "app"), name: "app" },
            {
              repositoryPath: lib,
              worktreePath: path.join(taskRoot, "ctx", "vendor", "lib"),
              name: "lib",
            },
          ],
        };
        yield* taskFolders.put(taskFolder);
        const expected = {
          folders: [
            {
              name: "app",
              path: path.join(taskRoot, "app"),
              isGitRepository: true,
              repositoryPath: app,
            },
            {
              name: "lib",
              path: path.join(taskRoot, "ctx", "vendor", "lib"),
              isGitRepository: true,
              repositoryPath: lib,
            },
          ],
          // Only the sibling lies outside the thread's folder, under both of its spellings.
          extraRoots: [
            path.join(taskRoot, "app"),
            path.join(realWorktrees, "x", "feature-0123", "app"),
          ],
        };
        // The thread stores the path as named; a sandbox or Git may hand back the resolved one.
        for (const worktreePath of [
          path.join(taskRoot, "ctx"),
          path.join(realWorktrees, "x", "feature-0123", "ctx"),
        ]) {
          assert.deepEqual(
            yield* workspaceFolders.forThread({ projectId, worktreePath }),
            expected,
          );
        }
        assert.deepEqual(
          yield* taskFolders.findContaining(
            path.join(realWorktrees, "x", "feature-0123", "app", "src"),
          ),
          taskFolder,
        );
        // A single worktree beside it is no task folder.
        assert.deepEqual(
          yield* workspaceFolders.forThread({
            projectId,
            worktreePath: path.join(worktrees, "x", "single"),
          }),
          { folders: [], extraRoots: [] },
        );
      }).pipe(Effect.provide(layerFor({ workspaceRoot: ctx, trackedFolders })));
    }),
  );

  it.effect(
    "expands managed projects (roots + tracked folders), dedupes realpaths, and skips deleted/missing ones",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* makeTempDir;
        const primaryRoot = path.join(tmp, "primary");
        const worktreeRoot = path.join(tmp, "wt-primary");
        const managedGitRoot = path.join(tmp, "managed-git");
        const managedGitExtra = path.join(tmp, "managed-git-extra");
        const managedPlainRoot = path.join(tmp, "managed-plain");
        const deletedRoot = path.join(tmp, "deleted-proj");
        const insidePrimary = path.join(primaryRoot, "nested-plain");
        for (const dir of [
          primaryRoot,
          worktreeRoot,
          path.join(managedGitRoot, ".git"),
          path.join(managedGitRoot, ".agents", "skills", "deploy"),
          path.join(managedGitRoot, ".claude", "agents"),
          managedGitExtra,
          managedPlainRoot,
          path.join(deletedRoot, ".git"),
          insidePrimary,
        ]) {
          yield* fileSystem.makeDirectory(dir, { recursive: true });
        }
        yield* fileSystem.writeFileString(path.join(managedGitRoot, "AGENTS.md"), "# Managed\n");
        yield* fileSystem.writeFileString(
          path.join(managedGitRoot, ".agents", "skills", "deploy", "SKILL.md"),
          "# Deploy\n",
        );
        yield* fileSystem.writeFileString(
          path.join(managedGitRoot, ".claude", "agents", "reviewer.md"),
          "# Reviewer\n",
        );
        const gitAlias = path.join(managedGitRoot, ".");

        const managedGitId = ProjectId.make("project:managed-git");
        const managedPlainId = ProjectId.make("project:managed-plain");
        const managedDupId = ProjectId.make("project:managed-dup");
        const deletedId = ProjectId.make("project:deleted");
        const missingDiskId = ProjectId.make("project:missing-disk");
        const unknownId = ProjectId.make("project:unknown");
        const insideId = ProjectId.make("project:inside");

        const mkRow = (
          id: ProjectId,
          title: string,
          workspaceRoot: string,
          trackedFolders: ReadonlyArray<ProjectTrackedFolder> = [],
          deletedAt: string | null = null,
        ) => ({
          projectId: id,
          title,
          hasCustomTitle: false,
          workspaceRoot,
          defaultModelSelection: null,
          defaultThreadEnvMode: null,
          autoPull: false,
          faviconPath: null,
          projectIcon: null,
          scripts: [],
          trackedFolders,
          pinnedAt: null,
          archivedAt: null,
          createdAt: "2026-06-21T00:00:00.000Z",
          updatedAt: "2026-06-21T00:00:00.000Z",
          deletedAt,
        });

        const rows = new Map([
          [projectId, mkRow(projectId, "Primary", primaryRoot)],
          [
            managedGitId,
            mkRow(managedGitId, "Shared Name", managedGitRoot, [
              { name: "extra", path: managedGitExtra },
            ]),
          ],
          [managedPlainId, mkRow(managedPlainId, "Shared Name", managedPlainRoot)],
          [managedDupId, mkRow(managedDupId, "Alias", gitAlias)],
          [deletedId, mkRow(deletedId, "Deleted", deletedRoot, [], "2026-06-22T00:00:00.000Z")],
          [missingDiskId, mkRow(missingDiskId, "Gone", path.join(tmp, "does-not-exist"))],
          [insideId, mkRow(insideId, "Nested", insidePrimary)],
        ]);

        const layer = WorkspaceFolders.layer.pipe(
          Layer.provide(
            Layer.mock(ProjectStore.ProjectStoreV2)({
              get: (id) => Effect.succeed(Option.fromNullishOr(rows.get(id))),
            }),
          ),
          Layer.provideMerge(
            TaskFolderStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
          ),
        );

        yield* Effect.gen(function* () {
          const workspaceFolders = yield* WorkspaceFolders.WorkspaceFolders;
          const result = yield* workspaceFolders.forThread({
            projectId,
            worktreePath: null,
            managedProjectIds: [
              projectId,
              managedGitId,
              managedDupId,
              managedPlainId,
              deletedId,
              missingDiskId,
              unknownId,
              insideId,
              managedGitId,
            ],
          });
          assert.deepEqual(result, {
            folders: [
              {
                name: "Shared Name",
                path: managedGitRoot,
                isGitRepository: true,
                projectId: managedGitId,
              },
              {
                name: "extra",
                path: managedGitExtra,
                isGitRepository: false,
                projectId: managedGitId,
              },
              {
                name: "Shared Name (2)",
                path: managedPlainRoot,
                isGitRepository: false,
                projectId: managedPlainId,
              },
              {
                name: "Nested",
                path: insidePrimary,
                isGitRepository: false,
                projectId: insideId,
              },
            ],
            extraRoots: [managedGitRoot, managedGitExtra, managedPlainRoot],
          });

          const withWorktree = yield* workspaceFolders.forThread({
            projectId,
            worktreePath: worktreeRoot,
            managedProjectIds: [managedPlainId],
          });
          assert.deepEqual(withWorktree, {
            folders: [
              {
                name: "Shared Name",
                path: managedPlainRoot,
                isGitRepository: false,
                projectId: managedPlainId,
              },
            ],
            extraRoots: [managedPlainRoot],
          });

          const withConfigIndex = yield* workspaceFolders.forThread({
            projectId,
            worktreePath: null,
            managedProjectIds: [managedGitId, managedPlainId],
            includeConfigIndex: true,
          });
          assert.deepEqual(withConfigIndex, {
            folders: [
              {
                name: "Shared Name",
                path: managedGitRoot,
                isGitRepository: true,
                projectId: managedGitId,
                config: {
                  instructions: ["AGENTS.md"],
                  skills: [".agents/skills/deploy/SKILL.md"],
                  agents: [".claude/agents/reviewer.md"],
                },
              },
              {
                name: "extra",
                path: managedGitExtra,
                isGitRepository: false,
                projectId: managedGitId,
              },
              {
                name: "Shared Name (2)",
                path: managedPlainRoot,
                isGitRepository: false,
                projectId: managedPlainId,
              },
            ],
            extraRoots: [managedGitRoot, managedGitExtra, managedPlainRoot],
          });
          // Folders without config files omit the `config` property entirely.
          assert.notProperty(withConfigIndex.folders[1]!, "config");
          assert.notProperty(withConfigIndex.folders[2]!, "config");
          // Default calls without `includeConfigIndex` leave `config` unset even when files exist.
          assert.notProperty(result.folders[0]!, "config");
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "returns identical scan, list, and forThread results with native worker enabled vs disabled",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* makeTempDir;
        const root = path.join(tmp, "wrapper");
        const outside = path.join(tmp, "outside");
        const worktreeRoot = path.join(tmp, "wt-primary");
        const managedGitRoot = path.join(tmp, "managed-git");
        const managedGitExtra = path.join(tmp, "managed-git-extra");
        const managedPlainRoot = path.join(tmp, "managed-plain");
        const deletedRoot = path.join(tmp, "deleted-proj");
        const insidePrimary = path.join(root, "nested-plain");
        const cut = `${"a".repeat(127)}🚀`;
        const fits = `${"b".repeat(126)}🚀`;
        const padded = `${" ".repeat(127)}🚀`;

        for (const folder of [
          ".git",
          `${cut}/.git`,
          `${fits}/.git`,
          `${padded}/.git`,
          "api/.git",
          "web/.git",
          "sub/.git",
          "notes",
          "src/svc/.git",
          "vendor/big/.git",
          "tree",
          ".hidden/.git",
          "node_modules/.git",
        ]) {
          yield* fileSystem.makeDirectory(path.join(root, folder), { recursive: true });
        }
        for (const dir of [
          path.join(outside, ".git"),
          worktreeRoot,
          path.join(managedGitRoot, ".git"),
          path.join(managedGitRoot, "child-repo", ".git"),
          path.join(managedGitRoot, ".agents", "skills", "deploy"),
          managedGitExtra,
          managedPlainRoot,
          path.join(deletedRoot, ".git"),
          insidePrimary,
        ]) {
          yield* fileSystem.makeDirectory(dir, { recursive: true });
        }
        yield* fileSystem.writeFileString(path.join(managedGitRoot, "AGENTS.md"), "# Parity\n");
        yield* fileSystem.writeFileString(
          path.join(managedGitRoot, ".agents", "skills", "deploy", "SKILL.md"),
          "# Deploy\n",
        );
        if (symlinksSupported) {
          yield* fileSystem.symlink(outside, path.join(root, "linked"));
          yield* fileSystem.symlink(root, path.join(root, "self"));
        }
        yield* fileSystem.writeFileString(
          path.join(root, "tree", ".git"),
          `gitdir: ${path.join(root, "api", ".git", "worktrees", "tree")}\n`,
        );
        yield* fileSystem.writeFileString(
          path.join(root, ".gitmodules"),
          '[submodule "sub"]\n\tpath = sub\n\turl = https://example.test/sub.git\n',
        );
        yield* fileSystem.writeFileString(
          path.join(root, "zerocode.json"),
          JSON.stringify({ ignoreRepositories: ["vendor/big"] }),
        );
        yield* fileSystem.writeFileString(
          path.join(root, "team.code-workspace"),
          `{
            // JSONC comments and trailing commas.
            "folders": [
              { "path": "api", "name": "API" },
              { "path": "notes" },
              { "path": "../outside" },
              { "path": "tree" },
              { "path": "gone" },
              { "path": "." },
            ],
          }`,
        );

        const managedGitId = ProjectId.make("project:parity-managed-git");
        const managedPlainId = ProjectId.make("project:parity-managed-plain");
        const managedDupId = ProjectId.make("project:parity-managed-dup");
        const deletedId = ProjectId.make("project:parity-deleted");
        const missingDiskId = ProjectId.make("project:parity-missing-disk");
        const insideId = ProjectId.make("project:parity-inside");

        const mkRow = (
          id: ProjectId,
          title: string,
          workspaceRoot: string,
          trackedFolders: ReadonlyArray<ProjectTrackedFolder> = [],
          deletedAt: string | null = null,
        ) => ({
          projectId: id,
          title,
          hasCustomTitle: false,
          workspaceRoot,
          defaultModelSelection: null,
          defaultThreadEnvMode: null,
          autoPull: false,
          faviconPath: null,
          projectIcon: null,
          scripts: [],
          trackedFolders,
          pinnedAt: null,
          archivedAt: null,
          createdAt: "2026-06-21T00:00:00.000Z",
          updatedAt: "2026-06-21T00:00:00.000Z",
          deletedAt,
        });

        const rows = new Map([
          [
            projectId,
            mkRow(projectId, "Primary", root, [
              { path: path.join(root, "gone"), name: "gone", discovered: true },
              { path: outside, name: "Outside" },
              { path: path.join(root, "notes"), name: "Notes" },
              { path: path.join(tmp, "missing-added"), name: "Missing" },
            ]),
          ],
          [
            managedGitId,
            mkRow(managedGitId, "Shared Name", managedGitRoot, [
              { name: "extra", path: managedGitExtra },
            ]),
          ],
          [managedPlainId, mkRow(managedPlainId, "Shared Name", managedPlainRoot)],
          [managedDupId, mkRow(managedDupId, "Alias", path.join(managedGitRoot, "."))],
          [deletedId, mkRow(deletedId, "Deleted", deletedRoot, [], "2026-06-22T00:00:00.000Z")],
          [missingDiskId, mkRow(missingDiskId, "Gone", path.join(tmp, "does-not-exist"))],
          [insideId, mkRow(insideId, "Nested", insidePrimary)],
        ]);

        const layer = WorkspaceFolders.layer.pipe(
          Layer.provide(
            Layer.mock(ProjectStore.ProjectStoreV2)({
              get: (id) => Effect.succeed(Option.fromNullishOr(rows.get(id))),
            }),
          ),
          Layer.provideMerge(
            TaskFolderStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
          ),
        );

        const managedProjectIds = [
          projectId,
          managedGitId,
          managedDupId,
          managedPlainId,
          deletedId,
          missingDiskId,
          insideId,
          managedGitId,
        ];

        const captureAll = Effect.gen(function* () {
          const workspaceFolders = yield* WorkspaceFolders.WorkspaceFolders;
          const scanResult = yield* workspaceFolders.scan({ workspaceRoot: `${root}${path.sep}` });
          const scanMissingError = yield* workspaceFolders
            .scan({ workspaceRoot: path.join(root, "gone") })
            .pipe(Effect.flip);
          const listResult = yield* workspaceFolders.list({ projectId });
          const forThreadPrimary = yield* workspaceFolders.forThread({
            projectId,
            worktreePath: null,
          });
          const forThreadManaged = yield* workspaceFolders.forThread({
            projectId,
            worktreePath: null,
            managedProjectIds,
          });
          const forThreadManagedWithConfig = yield* workspaceFolders.forThread({
            projectId,
            worktreePath: null,
            managedProjectIds,
            includeConfigIndex: true,
          });
          const forThreadWorktreeManaged = yield* workspaceFolders.forThread({
            projectId,
            worktreePath: worktreeRoot,
            managedProjectIds: [managedGitId, managedPlainId],
          });
          return {
            scanResult,
            scanMissingTag: scanMissingError._tag,
            listResult,
            forThreadPrimary,
            forThreadManaged,
            forThreadManagedWithConfig,
            forThreadWorktreeManaged,
          };
        }).pipe(Effect.provide(layer));

        const hostEnv = HostProcess.Environment.defaultValue();
        const previousDisabled = hostEnv.ZEROCODE_GIT_WORKSPACE_DISABLED;
        yield* Effect.ensuring(
          Effect.gen(function* () {
            delete hostEnv.ZEROCODE_GIT_WORKSPACE_DISABLED;
            assert.isNotNull(resolveGitWorkspaceBinaryPath());
            const nativeResults = yield* captureAll;

            hostEnv.ZEROCODE_GIT_WORKSPACE_DISABLED = "1";
            assert.isNull(resolveGitWorkspaceBinaryPath());
            const fallbackResults = yield* captureAll;

            assert.deepEqual(nativeResults, fallbackResults);
            assert.equal(nativeResults.scanMissingTag, "WorkspaceFoldersError");
            assert.isTrue(nativeResults.scanResult.folders.some((f) => f.name === "a".repeat(127)));
            assert.isTrue(nativeResults.scanResult.folders.some((f) => f.name === "🚀"));
            assert.isFalse(
              nativeResults.scanResult.folders.some((f) => f.path === path.join(root, "sub")),
            );
            const managedWithoutConfig = nativeResults.forThreadManaged.folders.find(
              (f) => f.path === managedGitRoot,
            );
            const managedWithConfig = nativeResults.forThreadManagedWithConfig.folders.find(
              (f) => f.path === managedGitRoot,
            );
            assert.isUndefined(managedWithoutConfig?.config);
            assert.deepEqual(managedWithConfig?.config, {
              instructions: ["AGENTS.md"],
              skills: [".agents/skills/deploy/SKILL.md"],
            });
          }),
          Effect.sync(() => {
            stopNativeGitWorkspace();
            if (previousDisabled === undefined) {
              delete hostEnv.ZEROCODE_GIT_WORKSPACE_DISABLED;
            } else {
              hostEnv.ZEROCODE_GIT_WORKSPACE_DISABLED = previousDisabled;
            }
          }),
        );
      }),
  );

  it.effect("backfills projectId when a managed subproject overlaps a primary tracked folder", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmp = yield* makeTempDir;
      const primaryRoot = path.join(tmp, "majin");
      const nestedSubRepo = path.join(primaryRoot, "repos", "bastion");
      yield* fileSystem.makeDirectory(path.join(nestedSubRepo, ".git"), { recursive: true });

      const primaryId = ProjectId.make("project:primary-overlap");
      const bastionId = ProjectId.make("project:bastion-overlap");
      const makeRow = (
        id: ProjectId,
        title: string,
        workspaceRoot: string,
        trackedFolders: ReadonlyArray<ProjectTrackedFolder> = [],
      ) => ({
        projectId: id,
        title,
        hasCustomTitle: false,
        workspaceRoot,
        defaultModelSelection: null,
        defaultThreadEnvMode: null,
        autoPull: false,
        faviconPath: null,
        projectIcon: null,
        scripts: [],
        trackedFolders,
        pinnedAt: null,
        archivedAt: null,
        createdAt: "2026-06-21T00:00:00.000Z",
        updatedAt: "2026-06-21T00:00:00.000Z",
        deletedAt: null,
      });

      const rows = new Map([
        [
          primaryId,
          makeRow(primaryId, "Majin", primaryRoot, [
            { name: "bastion", path: nestedSubRepo, discovered: true },
          ]),
        ],
        [bastionId, makeRow(bastionId, "Bastion", nestedSubRepo)],
      ]);

      const layer = WorkspaceFolders.layer.pipe(
        Layer.provide(
          Layer.mock(ProjectStore.ProjectStoreV2)({
            get: (id) => Effect.succeed(Option.fromNullishOr(rows.get(id))),
          }),
        ),
        Layer.provideMerge(
          TaskFolderStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
        ),
      );

      const result = yield* Effect.flatMap(WorkspaceFolders.WorkspaceFolders, (ws) =>
        ws.forThread({
          projectId: primaryId,
          worktreePath: null,
          managedProjectIds: [bastionId],
        }),
      ).pipe(Effect.provide(layer));

      assert.lengthOf(result.folders, 1);
      assert.equal(result.folders[0]?.path, nestedSubRepo);
      assert.equal(result.folders[0]?.projectId, bastionId);
      assert.isTrue(result.folders[0]?.isGitRepository);
    }),
  );
});
