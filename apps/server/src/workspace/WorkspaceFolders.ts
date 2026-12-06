import {
  normalizeManagedProjectIds,
  PROJECT_TRACKED_FOLDERS_MAX,
  type ProjectId,
  type ProjectTrackedFolder,
  type TaskFolder,
  type WorkspaceFolder,
  WorkspaceFoldersError,
  type WorkspaceListFoldersInput,
  type WorkspaceListFoldersResult,
  type WorkspaceScanFoldersInput,
  type WorkspaceScanFoldersResult,
} from "@zerocode/contracts";
import { expandHomePath } from "@zerocode/provider-core/server/pathExpansion";
import { splitsSurrogatePair } from "@zerocode/shared/assistantCitations";
import * as HostProcess from "@zerocode/shared/HostProcess";
import { fromLenientJson } from "@zerocode/shared/schemaJson";
import { ZEROCODE_PROJECT_FILE_NAME } from "@zerocode/contracts";
import { parseZeroCodeProjectFile } from "@zerocode/shared/zeroCodeProjectFile";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { classifyFoldersEffect, scanWorkspaceFoldersEffect } from "../vcs/nativeGitWorkspace.ts";
import { isWithinRoot } from "./KnownWorkspaces.ts";
import * as TaskFolderStore from "./TaskFolderStore.ts";
import { discoverFolderConfig, type ThreadFolderConfig } from "./WorkspaceFolderConfigs.ts";

/** A tracked folder a thread works in, besides its own cwd. */
export interface ThreadFolder {
  readonly name: string;
  readonly path: string;
  readonly isGitRepository: boolean;
  /** Owning project when this folder comes from a thread's managed projects. */
  readonly projectId?: ProjectId;
  /** The folder `path` is a checkout of. Absent when `path` is that folder. */
  readonly repositoryPath?: string;
  /** Discovered agent instruction files, skills, and subagent definitions in this folder. */
  readonly config?: ThreadFolderConfig;
}

export interface ThreadWorkspace {
  readonly folders: ReadonlyArray<ThreadFolder>;
  /** Paths of the folders outside the thread's cwd, which an agent needs granted to reach. */
  readonly extraRoots: ReadonlyArray<string>;
}

const EMPTY_WORKSPACE: ThreadWorkspace = { folders: [], extraRoots: [] };
// Each one costs a status per turn.
const THREAD_SUBMODULES_MAX = 32;

export class WorkspaceFolders extends Context.Service<
  WorkspaceFolders,
  {
    /**
     * The tracked folders a thread reaches. A thread in a task folder reaches that folder's
     * worktrees; one in a single worktree reaches none, since the project's checkouts are shared.
     */
    readonly forThread: (input: {
      readonly projectId: ProjectId;
      readonly worktreePath: string | null;
      readonly managedProjectIds?: ReadonlyArray<ProjectId> | undefined;
      readonly includeConfigIndex?: boolean | undefined;
    }) => Effect.Effect<ThreadWorkspace, WorkspaceFoldersError>;
    /**
     * Submodules checked out inside the thread's cwd or its folders. Their repository owns how
     * they get there, so they are reviewed like the folders but never granted or announced.
     */
    readonly submodules: (input: {
      readonly projectId: ProjectId;
      readonly worktreePath: string | null;
      /** The thread's `forThread` folders; passed in so the project is walked once. */
      readonly folders: ReadonlyArray<ThreadFolder>;
    }) => Effect.Effect<ReadonlyArray<ThreadFolder>, WorkspaceFoldersError>;
    readonly list: (
      input: WorkspaceListFoldersInput,
    ) => Effect.Effect<WorkspaceListFoldersResult, WorkspaceFoldersError>;
    readonly scan: (
      input: WorkspaceScanFoldersInput,
    ) => Effect.Effect<WorkspaceScanFoldersResult, WorkspaceFoldersError>;
  }
>()("zerocode/workspace/WorkspaceFolders") {}

const DETECTION_CONCURRENCY = 8;
// What `ProjectTrackedFolder.name` allows.
const FOLDER_NAME_MAX = 128;
const boundedName = (name: string) => {
  const trimmed = name.trimStart();
  const end = splitsSurrogatePair(trimmed, FOLDER_NAME_MAX) ? FOLDER_NAME_MAX - 1 : FOLDER_NAME_MAX;
  return trimmed.slice(0, end).trimEnd();
};
const CODE_WORKSPACE_EXTENSION = ".code-workspace";

const decodeCodeWorkspace = Schema.decodeUnknownEffect(
  fromLenientJson(
    Schema.Struct({
      folders: Schema.optional(
        Schema.Array(
          Schema.Struct({
            path: Schema.optional(Schema.String),
            name: Schema.optional(Schema.String),
          }),
        ),
      ),
    }),
  ),
);

/** Submodule paths a `.gitmodules` file declares, relative to its folder with `/` separators. */
export const parseGitmodulesPaths = (text: string): ReadonlyArray<string> =>
  text.split(/\r?\n/).flatMap((line) => {
    const value = /^\s*path\s*=\s*(.*?)\s*$/.exec(line)?.[1];
    if (value === undefined) return [];
    const normalized = value.replaceAll('"', "").replaceAll("\\", "/").replace(/\/+$/, "");
    return normalized === "" ? [] : [normalized];
  });

// Built once per operation: the probes share the caller's file system and path services.
const folderProbes = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const exists = (target: string) =>
    fileSystem.exists(target).pipe(Effect.orElseSucceed(() => false));

  // Sandboxes and containment checks work on what a path resolves to, not on a symlink's name.
  const realPath = (target: string) =>
    fileSystem.realPath(target).pipe(Effect.orElseSucceed(() => target));

  // A repository is a folder with its own `.git`; a folder deeper inside one is plain files.
  // Untraced: it runs once per folder inside the calling operation's span.
  const classify = Effect.fnUntraced(function* (
    folder: ProjectTrackedFolder,
  ): Effect.fn.Return<WorkspaceFolder> {
    if (yield* exists(path.join(folder.path, ".git"))) return { ...folder, state: "git" };
    return { ...folder, state: (yield* exists(folder.path)) ? "plain" : "missing" };
  });

  // A linked worktree and a submodule keep `.git` as a file; both follow another repository.
  const ownsHistory = (folder: string) =>
    fileSystem.stat(path.join(folder, ".git")).pipe(
      Effect.map((info) => info.type === "Directory"),
      Effect.orElseSucceed(() => false),
    );

  const childFolders = (folder: string) =>
    fileSystem.readDirectory(folder).pipe(
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
      Effect.map((names) =>
        names
          .filter((name) => !name.startsWith(".") && name !== "node_modules")
          .toSorted()
          .map((name) => path.join(folder, name)),
      ),
    );

  return { exists, realPath, classify, ownsHistory, childFolders };
});

const readCodeWorkspaceFolders = Effect.fn("WorkspaceFolders.readCodeWorkspaceFolders")(function* (
  root: string,
  fileName: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const document = yield* fileSystem
    .readFileString(path.join(root, fileName))
    .pipe(Effect.flatMap(decodeCodeWorkspace), Effect.option);
  if (Option.isNone(document)) return null;
  return (document.value.folders ?? []).flatMap((folder) => {
    const folderPath = folder.path?.trim();
    if (folderPath === undefined || folderPath === "") return [];
    const resolved = path.resolve(root, folderPath);
    return [
      {
        path: resolved,
        name: boundedName(folder.name?.trim() ?? "") || boundedName(path.basename(resolved)),
      },
    ];
  });
});

/**
 * Finds the repositories under `workspaceRoot` and the folders its `.code-workspace` file lists.
 */
const scanFolders = Effect.fn("WorkspaceFolders.scan")(function* (
  input: WorkspaceScanFoldersInput,
  limit: number = PROJECT_TRACKED_FOLDERS_MAX,
): Effect.fn.Return<
  WorkspaceScanFoldersResult,
  WorkspaceFoldersError,
  FileSystem.FileSystem | Path.Path
> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { exists, realPath, classify, ownsHistory, childFolders } = yield* folderProbes;
  const root = path.resolve(
    expandHomePath(input.workspaceRoot.trim(), yield* HostProcess.HomeDirectory),
  );
  const scanned = yield* scanWorkspaceFoldersEffect(root);
  if (scanned !== null && scanned.ok) {
    const codeWorkspaceFile = scanned.codeWorkspaceFile;
    const listed =
      codeWorkspaceFile === null ? null : yield* readCodeWorkspaceFolders(root, codeWorkspaceFile);
    const submodules = new Set(scanned.submodules);
    const realRoot = scanned.realRoot;
    let listedEntries: Array<{
      readonly folder: {
        readonly path: string;
        readonly name: string;
        readonly source: "code-workspace";
      };
      readonly real: string;
      readonly state: "git" | "plain" | "missing";
    }> = [];
    if (listed !== null && listed.length > 0) {
      const nativeListed = yield* classifyFoldersEffect(listed.map((folder) => folder.path));
      if (nativeListed !== null) {
        listedEntries = listed.map((folder, index) => {
          const entry = nativeListed[index]!;
          return {
            folder: { ...folder, source: "code-workspace" as const },
            real: entry.realPath,
            state: entry.state,
          };
        });
      } else {
        listedEntries = yield* Effect.forEach(
          listed,
          (folder) =>
            Effect.all([realPath(folder.path), classify(folder)]).pipe(
              Effect.map(([real, classified]) => ({
                folder: { ...folder, source: "code-workspace" as const },
                real,
                state: classified.state,
              })),
            ),
          { concurrency: DETECTION_CONCURRENCY },
        );
      }
    }
    const childEntries = scanned.children.map((child) => ({
      folder: {
        path: child.path,
        name: boundedName(child.name),
        source: "child" as const,
      },
      real: child.realPath,
      state: "git" as const,
    }));
    const seen = new Set<string>();
    const folders = [...listedEntries, ...childEntries].flatMap(({ folder, real, state }) => {
      // The scanned folder and its parents are never tracked, however a symlink names them.
      if (seen.has(real) || isWithinRoot(path, realRoot, real)) return [];
      seen.add(real);
      // Submodules follow their parent repository.
      if (submodules.has(path.relative(root, folder.path).split(path.sep).join("/"))) return [];
      return state === "missing" ? [] : [{ ...folder, isGitRepository: state === "git" }];
    });
    return {
      workspaceRoot: root,
      isGitRepository: scanned.isGitRepository,
      codeWorkspaceFile:
        listed === null || codeWorkspaceFile === null ? null : path.join(root, codeWorkspaceFile),
      folders: folders.slice(0, limit),
    };
  }
  const names = (yield* fileSystem
    .readDirectory(root)
    .pipe(
      Effect.mapError(
        () => new WorkspaceFoldersError({ operation: "scan", detail: `Could not read ${root}.` }),
      ),
    )).toSorted();
  const codeWorkspaceFile = names.find((name) => name.endsWith(CODE_WORKSPACE_EXTENSION)) ?? null;
  const listed =
    codeWorkspaceFile === null ? null : yield* readCodeWorkspaceFolders(root, codeWorkspaceFile);
  // A worktree of another repository is that repository's, so only folders with their own
  // history are offered. A plain child is looked into once: wrappers keep repositories under
  // folders such as `src` or `packages`.
  const children = yield* Effect.forEach(
    names.filter((name) => !name.startsWith(".") && name !== "node_modules"),
    (name) => {
      const folderPath = path.join(root, name);
      return Effect.gen(function* () {
        if (yield* ownsHistory(folderPath)) return [{ path: folderPath, name: boundedName(name) }];
        if (yield* exists(path.join(folderPath, ".git"))) return [];
        const nested = yield* Effect.filter(yield* childFolders(folderPath), ownsHistory, {
          concurrency: DETECTION_CONCURRENCY,
        });
        return nested.map((nestedPath) => ({
          path: nestedPath,
          name: boundedName(path.basename(nestedPath)),
        }));
      });
    },
    { concurrency: DETECTION_CONCURRENCY },
  );
  const submodules = new Set(
    parseGitmodulesPaths(
      yield* fileSystem
        .readFileString(path.join(root, ".gitmodules"))
        .pipe(Effect.orElseSucceed(() => "")),
    ),
  );
  const realRoot = yield* realPath(root);
  const resolved = yield* Effect.forEach(
    [
      ...(listed ?? []).map((folder) => ({ ...folder, source: "code-workspace" as const })),
      ...children.flat().map((folder) => ({ ...folder, source: "child" as const })),
    ],
    (folder) => realPath(folder.path).pipe(Effect.map((real) => ({ folder, real }))),
    { concurrency: DETECTION_CONCURRENCY },
  );
  const seen = new Set<string>();
  const candidates = resolved.flatMap(({ folder, real }) => {
    // The scanned folder and its parents are never tracked, however a symlink names them.
    if (seen.has(real) || isWithinRoot(path, realRoot, real)) return [];
    seen.add(real);
    // Submodules follow their parent repository.
    return submodules.has(path.relative(root, folder.path).split(path.sep).join("/"))
      ? []
      : [folder];
  });
  // Capped after the missing ones are dropped: dead entries must not hide the folders that exist.
  const folders = yield* Effect.forEach(
    candidates,
    (folder) =>
      classify(folder).pipe(
        Effect.map((classified) =>
          classified.state === "missing"
            ? []
            : [{ ...folder, isGitRepository: classified.state === "git" }],
        ),
      ),
    { concurrency: DETECTION_CONCURRENCY },
  );
  return {
    workspaceRoot: root,
    isGitRepository: yield* exists(path.join(root, ".git")),
    codeWorkspaceFile:
      listed === null || codeWorkspaceFile === null ? null : path.join(root, codeWorkspaceFile),
    folders: folders.flat().slice(0, limit),
  };
});

/**
 * The repositories inside a project folder, read from disk: the ones a scan finds there, less
 * those the project's `zerocode.json` leaves out. A folder outside it is never found this way, since
 * tracking one grants agents a place they could not reach before.
 */
export const discoverFolders = Effect.fn("WorkspaceFolders.discover")(function* (
  workspaceRoot: string,
): Effect.fn.Return<ReadonlyArray<ProjectTrackedFolder>, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { realPath, ownsHistory } = yield* folderProbes;
  const root = path.resolve(expandHomePath(workspaceRoot.trim(), yield* HostProcess.HomeDirectory));
  const ignored = (
    parseZeroCodeProjectFile(
      yield* fileSystem
        .readFileString(path.join(root, ZEROCODE_PROJECT_FILE_NAME))
        .pipe(Effect.orElseSucceed(() => "")),
    )?.ignoreRepositories ?? []
  ).map((entry) => path.resolve(root, entry));
  // Everything the scan could find would be dropped, so skip the walk.
  if (ignored.some((entry) => isWithinRoot(path, root, entry))) return [];
  // Uncapped: the folders outside the project are dropped below, and must not use up the room.
  const scan = yield* scanFolders({ workspaceRoot }, Number.POSITIVE_INFINITY).pipe(Effect.option);
  if (Option.isNone(scan)) return [];
  const candidates = scan.value.folders.filter(
    (folder) =>
      folder.isGitRepository &&
      !ignored.some((entry) => folder.path === entry || isWithinRoot(path, folder.path, entry)),
  );
  if (candidates.length === 0) return [];
  const native = yield* classifyFoldersEffect([root, ...candidates.map((folder) => folder.path)]);
  const inside =
    native !== null
      ? (() => {
          const realRoot = native[0]!.realPath;
          return candidates.filter((_, index) => {
            const entry = native[index + 1]!;
            return (
              entry.ownsHistory &&
              entry.realPath !== realRoot &&
              isWithinRoot(path, entry.realPath, realRoot)
            );
          });
        })()
      : yield* (() => {
          return Effect.gen(function* () {
            const realRoot = yield* realPath(root);
            return yield* Effect.filter(
              candidates,
              // A link to a repository elsewhere is not inside the project, whatever its name says, and a
              // worktree a workspace file lists follows another repository.
              (folder) =>
                Effect.all([realPath(folder.path), ownsHistory(folder.path)]).pipe(
                  Effect.map(
                    ([real, owns]) =>
                      owns && real !== realRoot && isWithinRoot(path, real, realRoot),
                  ),
                ),
              { concurrency: DETECTION_CONCURRENCY },
            );
          });
        })();
  return inside.map((folder) => ({ path: folder.path, name: folder.name, discovered: true }));
});

/**
 * The found repositories, then the folders someone added. Someone chose the added ones, so the
 * found ones give way when both do not fit.
 */
export const mergeProjectFolders = (
  discovered: ReadonlyArray<ProjectTrackedFolder>,
  trackedFolders: ReadonlyArray<ProjectTrackedFolder>,
): ReadonlyArray<ProjectTrackedFolder> => {
  const found = new Set(discovered.map((folder) => folder.path));
  const added = trackedFolders
    .filter((folder) => folder.discovered !== true && !found.has(folder.path))
    .slice(0, PROJECT_TRACKED_FOLDERS_MAX);
  return [...discovered.slice(0, PROJECT_TRACKED_FOLDERS_MAX - added.length), ...added];
};

/**
 * Every folder a project works in besides its own: the repositories found inside it now, then
 * the folders someone added. Read from disk each time, so a clone or a removal shows at once.
 */
export const projectFolders = Effect.fn("WorkspaceFolders.projectFolders")(function* (project: {
  readonly workspaceRoot: string;
  readonly trackedFolders: ReadonlyArray<ProjectTrackedFolder>;
}): Effect.fn.Return<
  ReadonlyArray<ProjectTrackedFolder>,
  never,
  FileSystem.FileSystem | Path.Path
> {
  return mergeProjectFolders(yield* discoverFolders(project.workspaceRoot), project.trackedFolders);
});

/** Whether two tracked lists name the same folders in the same order. */
export const sameProjectFolders = (
  left: ReadonlyArray<ProjectTrackedFolder>,
  right: ReadonlyArray<ProjectTrackedFolder>,
) =>
  left.length === right.length &&
  left.every((folder, index) => {
    const other = right[index]!;
    return (
      folder.path === other.path &&
      folder.name === other.name &&
      (folder.discovered === true) === (other.discovered === true)
    );
  });

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const taskFolders = yield* TaskFolderStore.TaskFolderStore;

  const { exists, realPath, classify } = yield* folderProbes;

  const readProject = Effect.fn("WorkspaceFolders.readProject")(function* (projectId: ProjectId) {
    const row = yield* projects
      .get(projectId)
      .pipe(
        Effect.mapError(
          () => new WorkspaceFoldersError({ operation: "list", detail: "Failed to read project." }),
        ),
      );
    if (Option.isNone(row)) {
      return yield* new WorkspaceFoldersError({
        operation: "list",
        detail: `Project ${projectId} was not found.`,
      });
    }
    return row.value;
  });

  const classifyAll = Effect.fnUntraced(function* (
    folders: ReadonlyArray<ProjectTrackedFolder>,
  ): Effect.fn.Return<ReadonlyArray<WorkspaceFolder>> {
    if (folders.length === 0) return [];
    const native = yield* classifyFoldersEffect(folders.map((folder) => folder.path));
    if (native !== null) {
      return folders.map((folder, index) => ({
        ...folder,
        state: native[index]!.state,
      }));
    }
    return yield* Effect.forEach(folders, classify, { concurrency: DETECTION_CONCURRENCY });
  });

  const classifyAllWithRealPath = Effect.fnUntraced(function* (
    folders: ReadonlyArray<ProjectTrackedFolder>,
  ) {
    if (folders.length === 0) return [];
    const native = yield* classifyFoldersEffect(folders.map((folder) => folder.path));
    if (native !== null) {
      return folders.map((folder, index) => ({
        folder: { ...folder, state: native[index]!.state } satisfies WorkspaceFolder,
        realPath: native[index]!.realPath,
      }));
    }
    const classified = yield* Effect.forEach(folders, classify, {
      concurrency: DETECTION_CONCURRENCY,
    });
    const reals = yield* Effect.forEach(classified, (folder) => realPath(folder.path), {
      concurrency: DETECTION_CONCURRENCY,
    });
    return classified.map((folder, index) => ({
      folder,
      realPath: reals[index]!,
    }));
  });

  const resolveRealPaths = Effect.fnUntraced(function* (targets: ReadonlyArray<string>) {
    if (targets.length === 0) return [];
    const native = yield* classifyFoldersEffect(targets);
    if (native !== null) {
      return native.map((entry) => entry.realPath);
    }
    return yield* Effect.forEach(targets, realPath, { concurrency: DETECTION_CONCURRENCY });
  });

  const foldersOf = (project: {
    readonly workspaceRoot: string;
    readonly trackedFolders: ReadonlyArray<ProjectTrackedFolder>;
  }) =>
    projectFolders(project).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

  // `identity` is `root` in the checkout the thread's was made from: it names the same submodule
  // in every worktree. `budget` is shared by one listing: a `.gitmodules` file is untrusted, and
  // one that repeats a path or links back to its parent would otherwise be walked without end.
  const submodulesBelow = (
    root: { readonly path: string; readonly identity: string },
    budget: { left: number; readonly visited: Set<string> },
  ): Effect.Effect<ReadonlyArray<ThreadFolder>> =>
    fileSystem.readFileString(path.join(root.path, ".gitmodules")).pipe(
      Effect.orElseSucceed(() => ""),
      Effect.flatMap((text) =>
        Effect.forEach(
          [...new Set(parseGitmodulesPaths(text))],
          Effect.fnUntraced(function* (relative) {
            const folder = path.resolve(root.path, relative);
            const identity = path.resolve(root.identity, relative);
            if (folder === root.path || !isWithinRoot(path, folder, root.path)) return [];
            // One that was never initialized is an empty folder.
            if (budget.left <= 0 || !(yield* exists(path.join(folder, ".git")))) return [];
            const real = yield* realPath(folder);
            // A committed symlink on the way must not lead the thread out of its repository.
            if (!isWithinRoot(path, real, yield* realPath(root.path))) return [];
            if (budget.left <= 0 || budget.visited.has(real)) return [];
            budget.visited.add(real);
            budget.left -= 1;
            return [
              {
                name: path.basename(folder),
                path: folder,
                isGitRepository: true,
                ...(identity === folder ? {} : { repositoryPath: identity }),
              },
              ...(yield* submodulesBelow({ path: folder, identity }, budget)),
            ];
          }),
          { concurrency: DETECTION_CONCURRENCY },
        ),
      ),
      Effect.map((found) => found.flat()),
    );

  const submodulesOf = Effect.fnUntraced(function* (
    roots: ReadonlyArray<{ readonly path: string; readonly identity: string }>,
  ) {
    const budget = {
      left: THREAD_SUBMODULES_MAX,
      visited: new Set(
        yield* Effect.forEach(roots, (root) => realPath(root.path), {
          concurrency: DETECTION_CONCURRENCY,
        }),
      ),
    };
    const found = yield* Effect.forEach(roots, (root) => submodulesBelow(root, budget), {
      concurrency: DETECTION_CONCURRENCY,
    });
    const taken = new Set(roots.map((root) => root.path));
    return found.flat().filter((folder) => !taken.has(folder.path));
  });

  // A task folder's worktrees stand in for the tracked folders: the thread is told about, granted
  // and checkpoints only those, never the checkouts they were made from.
  const forTaskFolder = Effect.fnUntraced(function* (worktreePath: string, taskFolder: TaskFolder) {
    const folders = taskFolder.repositories.map((repository) => ({
      name: repository.name,
      path: repository.worktreePath,
      isGitRepository: true,
      repositoryPath: repository.repositoryPath,
    }));
    const [cwd, ...folderReals] = yield* resolveRealPaths([
      worktreePath,
      ...folders.map((folder) => folder.path),
    ]);
    const outside = folders.flatMap((folder, index) => {
      const real = folderReals[index]!;
      return isWithinRoot(path, real, cwd!) ? [] : [folder.path, real];
    });
    return {
      workspace: { folders, extraRoots: [...new Set(outside)] },
      cwdRoot: cwd!,
      folderReals,
    };
  });

  const uniqueFolderName = (usedNames: Set<string>, preferred: string, fallback: string) => {
    const base = boundedName(preferred) || boundedName(fallback) || "folder";
    if (!usedNames.has(base)) {
      usedNames.add(base);
      return base;
    }
    let index = 2;
    while (usedNames.has(`${base} (${index})`)) {
      index += 1;
    }
    const candidate = `${base} (${index})`;
    usedNames.add(candidate);
    return candidate;
  };

  const expandManagedProjects = Effect.fnUntraced(function* (input: {
    readonly cwdRoot: string;
    readonly primary: ThreadWorkspace;
    readonly primaryRealPaths?: ReadonlyArray<string>;
    readonly managedProjectIds: ReadonlyArray<ProjectId>;
  }) {
    const folders: Array<ThreadFolder> = [...input.primary.folders];
    const extraRoots = [...input.primary.extraRoots];
    const primaryFolderRealPaths =
      input.primaryRealPaths ??
      (yield* resolveRealPaths(input.primary.folders.map((folder) => folder.path)));
    const seenRealPaths = new Set<string>([input.cwdRoot, ...primaryFolderRealPaths]);
    const folderIndexByRealPath = new Map<string, number>();
    for (let index = 0; index < folders.length; index++) {
      const real = primaryFolderRealPaths[index];
      if (real !== undefined && !folderIndexByRealPath.has(real)) {
        folderIndexByRealPath.set(real, index);
      }
    }
    const seenExtraRoots = new Set<string>(extraRoots);
    const usedNames = new Set<string>(input.primary.folders.map((folder) => folder.name));
    const addExtraRoot = (candidate: string) => {
      if (!seenExtraRoots.has(candidate)) {
        seenExtraRoots.add(candidate);
        extraRoots.push(candidate);
      }
    };

    for (const managedId of input.managedProjectIds) {
      const row = yield* projects.get(managedId).pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isNone(row) || row.value.deletedAt !== null) {
        continue;
      }
      const managedProject = row.value;
      const tracked = yield* foldersOf(managedProject);
      const candidates: Array<ProjectTrackedFolder> = [
        {
          name: managedProject.title || path.basename(managedProject.workspaceRoot) || managedId,
          path: managedProject.workspaceRoot,
        },
        ...tracked,
      ];
      const classified = yield* classifyAllWithRealPath(candidates);
      for (const { folder, realPath: real } of classified) {
        if (folder.state === "missing") {
          continue;
        }
        if (seenRealPaths.has(real)) {
          // A managed subproject that also sits inside the primary project's tracked folders
          // still needs its projectId so runtime instructions and subproject tools recognize it.
          const existingIndex = folderIndexByRealPath.get(real);
          if (existingIndex !== undefined) {
            const existing = folders[existingIndex];
            if (existing !== undefined && existing.projectId === undefined) {
              folders[existingIndex] = { ...existing, projectId: managedId };
            }
          }
          continue;
        }
        seenRealPaths.add(real);
        const name = uniqueFolderName(usedNames, folder.name, path.basename(folder.path));
        folderIndexByRealPath.set(real, folders.length);
        folders.push({
          name,
          path: folder.path,
          isGitRepository: folder.state === "git",
          projectId: managedId,
        });
        if (!isWithinRoot(path, real, input.cwdRoot)) {
          addExtraRoot(folder.path);
          addExtraRoot(real);
        }
      }
    }

    return { folders, extraRoots };
  });

  // Untraced: per-folder config enrichment inside WorkspaceFolders.forThread's span.
  const attachConfigIndex = Effect.fnUntraced(function* (
    workspace: ThreadWorkspace,
  ): Effect.fn.Return<ThreadWorkspace> {
    if (workspace.folders.length === 0) return workspace;
    const folders = yield* Effect.forEach(
      workspace.folders,
      Effect.fnUntraced(function* (folder) {
        const config = yield* discoverFolderConfig(folder.path).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        );
        return config === undefined ? folder : { ...folder, config };
      }),
      { concurrency: DETECTION_CONCURRENCY },
    );
    return { ...workspace, folders };
  });

  // Untraced: folder resolution helper inside WorkspaceFolders.forThread's span.
  const resolveThreadWorkspace = Effect.fnUntraced(function* (input: {
    readonly projectId: ProjectId;
    readonly worktreePath: string | null;
    readonly managedProjectIds?: ReadonlyArray<ProjectId> | undefined;
  }): Effect.fn.Return<ThreadWorkspace, WorkspaceFoldersError> {
    const managedIds = normalizeManagedProjectIds(input.managedProjectIds, input.projectId);
    if (input.worktreePath !== null) {
      const taskFolder = yield* taskFolders
        .findContaining(input.worktreePath)
        .pipe(
          Effect.mapError(
            (cause) => new WorkspaceFoldersError({ operation: "list", detail: cause.detail }),
          ),
        );
      if (taskFolder === null) {
        if (managedIds.length === 0) {
          return EMPTY_WORKSPACE;
        }
        const [cwdRoot] = yield* resolveRealPaths([input.worktreePath]);
        return yield* expandManagedProjects({
          cwdRoot: cwdRoot!,
          primary: EMPTY_WORKSPACE,
          primaryRealPaths: [],
          managedProjectIds: managedIds,
        });
      }
      const {
        workspace: primary,
        cwdRoot,
        folderReals,
      } = yield* forTaskFolder(input.worktreePath, taskFolder);
      if (managedIds.length === 0) {
        return primary;
      }
      return yield* expandManagedProjects({
        cwdRoot,
        primary,
        primaryRealPaths: folderReals,
        managedProjectIds: managedIds,
      });
    }
    const project = yield* readProject(input.projectId);
    const tracked = yield* foldersOf(project);
    let projectRoot: string;
    let folders: Array<ThreadFolder>;
    let primaryRealPaths: Array<string>;
    if (tracked.length === 0) {
      if (managedIds.length === 0) {
        return EMPTY_WORKSPACE;
      }
      const [resolvedRoot] = yield* resolveRealPaths([project.workspaceRoot]);
      projectRoot = resolvedRoot!;
      folders = [];
      primaryRealPaths = [];
    } else {
      const native = yield* classifyFoldersEffect([
        project.workspaceRoot,
        ...tracked.map((folder) => folder.path),
      ]);
      if (native !== null) {
        projectRoot = native[0]!.realPath;
        folders = [];
        primaryRealPaths = [];
        for (let index = 0; index < tracked.length; index += 1) {
          const folder = tracked[index]!;
          const classified = native[index + 1]!;
          if (classified.state === "missing") continue;
          folders.push({
            name: folder.name,
            path: folder.path,
            isGitRepository: classified.state === "git",
          });
          primaryRealPaths.push(classified.realPath);
        }
      } else {
        const classified = yield* Effect.forEach(tracked, classify, {
          concurrency: DETECTION_CONCURRENCY,
        });
        folders = classified.flatMap((folder) =>
          folder.state === "missing"
            ? []
            : [{ name: folder.name, path: folder.path, isGitRepository: folder.state === "git" }],
        );
        projectRoot = yield* realPath(project.workspaceRoot);
        primaryRealPaths =
          folders.length === 0
            ? []
            : yield* Effect.forEach(folders, (folder) => realPath(folder.path), {
                concurrency: DETECTION_CONCURRENCY,
              });
      }
    }
    // Both spellings are granted: agents are told the stored path, sandboxes check the real one.
    const outside = folders.flatMap((folder, index) => {
      const real = primaryRealPaths[index]!;
      return isWithinRoot(path, real, projectRoot) ? [] : [folder.path, real];
    });
    const primary: ThreadWorkspace =
      folders.length === 0 ? EMPTY_WORKSPACE : { folders, extraRoots: [...new Set(outside)] };
    if (managedIds.length === 0) {
      return primary;
    }
    return yield* expandManagedProjects({
      cwdRoot: projectRoot,
      primary,
      primaryRealPaths,
      managedProjectIds: managedIds,
    });
  });

  const forThread: WorkspaceFolders["Service"]["forThread"] = Effect.fn(
    "WorkspaceFolders.forThread",
  )(function* (input) {
    const workspace = yield* resolveThreadWorkspace(input);
    if (input.includeConfigIndex !== true || workspace.folders.length === 0) {
      return workspace;
    }
    return yield* attachConfigIndex(workspace);
  });

  const submodules: WorkspaceFolders["Service"]["submodules"] = Effect.fn(
    "WorkspaceFolders.submodules",
  )(function* (input) {
    // A worktree can outlive its project record; its submodules are then named by where they are.
    const projectRoot = yield* readProject(input.projectId).pipe(
      Effect.map((project) => path.resolve(project.workspaceRoot)),
      Effect.option,
    );
    const own = input.worktreePath === null ? null : path.resolve(input.worktreePath);
    const root = own ?? Option.getOrNull(projectRoot);
    if (root === null) return [];
    const identity = Option.getOrElse(projectRoot, () => root);
    return yield* submodulesOf([
      { path: root, identity },
      ...input.folders.flatMap((folder) =>
        folder.isGitRepository
          ? [{ path: folder.path, identity: folder.repositoryPath ?? folder.path }]
          : [],
      ),
    ]);
  });

  const list: WorkspaceFolders["Service"]["list"] = Effect.fn("WorkspaceFolders.list")(
    function* (input) {
      const project = yield* readProject(input.projectId);
      return { folders: yield* classifyAll(yield* foldersOf(project)) };
    },
  );

  const scan: WorkspaceFolders["Service"]["scan"] = (input) =>
    scanFolders(input).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

  return WorkspaceFolders.of({ forThread, submodules, list, scan });
});

export const layer = Layer.effect(WorkspaceFolders, make);
