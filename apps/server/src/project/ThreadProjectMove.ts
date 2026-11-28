import {
  CommandId,
  type OrchestrationV2ThreadShell,
  type ProjectId,
  type ThreadId,
} from "@zerocode/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import * as GitWorkflow from "../git/GitWorkflowService.ts";
import { threadHasUnfinishedWork } from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ManagedProjectFolders from "./ManagedProjectFolders.ts";
import * as ProjectService from "./ProjectService.ts";

export class ThreadProjectMoveError extends Schema.TaggedError<ThreadProjectMoveError>()(
  "ThreadProjectMoveError",
  {
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export class ThreadProjectMove extends Context.Service<
  ThreadProjectMove,
  {
    /**
     * Moves a thread (and its unlisted family threads and scheduled tasks) to another project,
     * relocating files out of a dedicated Scratch folder when safe without overwriting target files.
     */
    readonly move: (input: {
      readonly threadId: ThreadId;
      readonly projectId: ProjectId;
    }) => Effect.Effect<
      { readonly projectId: ProjectId; readonly movedFilesCount: number },
      ThreadProjectMoveError
    >;
  }
>()("zerocode/project/ThreadProjectMove") {}

const countFilesInTree: (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  targetPath: string,
) => Effect.Effect<number, PlatformError.PlatformError> = Effect.fn(
  "ThreadProjectMove.countFilesInTree",
)(function* (fileSystem: FileSystem.FileSystem, path: Path.Path, targetPath: string) {
  const info = yield* fileSystem.stat(targetPath);
  if (info.type !== "Directory") return 1;
  const entries = yield* fileSystem.readDirectory(targetPath);
  let total = 0;
  for (const entry of entries) {
    total += yield* countFilesInTree(fileSystem, path, path.join(targetPath, entry));
  }
  return total;
});

const resolveUniqueSiblingPath = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  targetDir: string,
  entryName: string,
) {
  const ext = path.extname(entryName);
  const stem = ext.length > 0 ? entryName.slice(0, -ext.length) : entryName;
  for (let index = 1; ; index++) {
    const suffix = index === 1 ? " (moved)" : ` (moved ${index})`;
    const candidate = path.join(targetDir, `${stem}${suffix}${ext}`);
    const existing = yield* fileSystem.stat(candidate).pipe(Effect.option);
    if (Option.isNone(existing)) return candidate;
  }
});

const moveOrCopyEntry = (
  fileSystem: FileSystem.FileSystem,
  srcPath: string,
  destPath: string,
  mode: "move" | "copy",
): Effect.Effect<void, PlatformError.PlatformError> =>
  mode === "copy"
    ? fileSystem.copy(srcPath, destPath)
    : fileSystem
        .rename(srcPath, destPath)
        .pipe(
          Effect.catch(() =>
            fileSystem
              .copy(srcPath, destPath)
              .pipe(Effect.andThen(fileSystem.remove(srcPath, { recursive: true }))),
          ),
        );

/**
 * Moves or copies directory contents from `sourceDir` into `targetDir` recursively.
 * Merges matching directories and disambiguates colliding files rather than overwriting them.
 */
export const relocateDirectoryContents: (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly sourceDir: string;
  readonly targetDir: string;
  readonly mode: "move" | "copy";
}) => Effect.Effect<number, PlatformError.PlatformError> = Effect.fn(
  "ThreadProjectMove.relocateDirectoryContents",
)(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly sourceDir: string;
  readonly targetDir: string;
  readonly mode: "move" | "copy";
}) {
  const { fileSystem, path, sourceDir, targetDir, mode } = input;
  const sourceInfo = yield* fileSystem.stat(sourceDir).pipe(Effect.option);
  if (Option.isNone(sourceInfo) || sourceInfo.value.type !== "Directory") {
    return 0;
  }
  yield* fileSystem.makeDirectory(targetDir, { recursive: true });
  const entries = yield* fileSystem.readDirectory(sourceDir);
  let movedCount = 0;

  for (const entry of entries) {
    const srcPath = path.join(sourceDir, entry);
    const destPath = path.join(targetDir, entry);
    const destInfo = yield* fileSystem.stat(destPath).pipe(Effect.option);
    const srcType = yield* fileSystem.stat(srcPath).pipe(
      Effect.map((info) => info.type),
      Effect.orElseSucceed(() => "File" as const),
    );

    if (Option.isNone(destInfo)) {
      yield* moveOrCopyEntry(fileSystem, srcPath, destPath, mode);
      movedCount += yield* countFilesInTree(fileSystem, path, destPath);
    } else if (srcType === "Directory" && destInfo.value.type === "Directory") {
      movedCount += yield* relocateDirectoryContents({
        fileSystem,
        path,
        sourceDir: srcPath,
        targetDir: destPath,
        mode,
      });
      if (mode === "move") {
        const remainingSubEntries = yield* fileSystem
          .readDirectory(srcPath)
          .pipe(Effect.orElseSucceed(() => [entry] as const));
        if (remainingSubEntries.length === 0) {
          yield* fileSystem.remove(srcPath, { recursive: true }).pipe(Effect.ignore);
        }
      }
    } else {
      const uniqueDestPath = yield* resolveUniqueSiblingPath(fileSystem, path, targetDir, entry);
      yield* moveOrCopyEntry(fileSystem, srcPath, uniqueDestPath, mode);
      movedCount += yield* countFilesInTree(fileSystem, path, uniqueDestPath);
    }
  }

  if (mode === "move") {
    const remaining = yield* fileSystem
      .readDirectory(sourceDir)
      .pipe(Effect.orElseSucceed(() => ["keep"] as const));
    if (remaining.length === 0) {
      yield* fileSystem.remove(sourceDir, { recursive: true }).pipe(Effect.ignore);
    }
  }
  return movedCount;
});

const make = Effect.gen(function* () {
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const projects = yield* ProjectService.ProjectService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
  const git = yield* GitWorkflow.GitWorkflowService;
  const random = yield* SecureRandom.SecureRandom;
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;

  const realPath = (folder: string) =>
    fileSystem.realPath(folder).pipe(Effect.orElseSucceed(() => path.resolve(folder)));

  const fail = (reason: string) => (cause: unknown) => {
    const dispatchCause =
      typeof cause === "object" &&
      cause !== null &&
      "cause" in cause &&
      typeof cause.cause === "string" &&
      cause.cause.trim().length > 0
        ? cause.cause
        : null;
    const message =
      dispatchCause ??
      (cause instanceof Error &&
      cause.message.trim().length > 0 &&
      reason === "Could not move thread."
        ? cause.message
        : reason);
    return new ThreadProjectMoveError({ reason: message, cause });
  };

  const randomId = random.uuidV4();

  const move: ThreadProjectMove["Service"]["move"] = Effect.fn("ThreadProjectMove.move")(
    function* (input) {
      const thread = yield* threads.getThreadShell(input.threadId).pipe(
        Effect.mapError(fail("Could not read the thread.")),
        Effect.filterOrFail(
          (shell): shell is OrchestrationV2ThreadShell =>
            shell !== null && shell.deletedAt === null,
          () => new ThreadProjectMoveError({ reason: "Thread not found." }),
        ),
      );
      if (thread.lineage.parentThreadId !== null) {
        return yield* new ThreadProjectMoveError({ reason: "Move the parent thread instead." });
      }
      if (thread.projectId === input.projectId) {
        return yield* new ThreadProjectMoveError({
          reason: "Thread is already in this project.",
        });
      }

      const sourceProject = yield* projects
        .getById(thread.projectId)
        .pipe(Effect.mapError(fail("Could not read the thread's current project.")));
      const targetProjectOption = yield* projects
        .getById(input.projectId)
        .pipe(Effect.mapError(fail("Could not read the target project.")));
      if (Option.isNone(targetProjectOption) || targetProjectOption.value.deletedAt !== null) {
        return yield* new ThreadProjectMoveError({ reason: "Target project not found." });
      }
      const targetProject = targetProjectOption.value;

      const familySnapshot = yield* Effect.flatten(
        threads.readShellSnapshot({ familyOf: thread.id }),
      ).pipe(Effect.mapError(fail("Could not read the thread family.")));
      const moveSet = new Map<ThreadId, OrchestrationV2ThreadShell>();
      moveSet.set(thread.id, thread);
      for (const candidate of [...familySnapshot.threads, ...familySnapshot.archivedThreads]) {
        if (candidate.deletedAt === null && candidate.projectId === thread.projectId) {
          moveSet.set(candidate.id, candidate);
        }
      }

      for (const candidate of moveSet.values()) {
        const records = yield* threads
          .getThreadRecords(candidate.id, ["runs", "runtimeRequests"], { turnItemTypes: [] })
          .pipe(Effect.mapError(fail(`Could not read "${candidate.title}".`)));
        if (threadHasUnfinishedWork(records)) {
          return yield* new ThreadProjectMoveError({
            reason: `"${candidate.title}" is still working. Finish or stop it first.`,
          });
        }
      }

      const sourceIsScratch = yield* managedFolders.isScratchProject(thread.projectId);
      const targetIsScratch = yield* managedFolders.isScratchProject(targetProject.id);
      const scratchRoot = Option.getOrUndefined(yield* managedFolders.scratchRoot);

      return yield* Effect.uninterruptible(
        Effect.gen(function* () {
          let allocatedScratchFolder: string | undefined;
          let targetWorktreePath: string | null = null;
          let targetBranch: string | null = null;
          let movedFilesCount = 0;

          if (targetIsScratch) {
            const folderOption = yield* managedFolders
              .folderForThread({
                projectId: targetProject.id,
                threadId: thread.id,
                text: thread.title,
              })
              .pipe(Effect.mapError(fail("Could not create a folder for this thread.")));
            if (Option.isNone(folderOption)) {
              return yield* new ThreadProjectMoveError({
                reason: "Threads without a project are unavailable on this environment.",
              });
            }
            allocatedScratchFolder = folderOption.value;
            targetWorktreePath = allocatedScratchFolder;
            targetBranch = null;
          } else {
            targetWorktreePath = null;
            targetBranch = yield* git
              .currentBranch(targetProject.workspaceRoot)
              .pipe(Effect.orElseSucceed(() => null));
          }

          const cleanupAllocatedFolder = () =>
            allocatedScratchFolder !== undefined && movedFilesCount === 0
              ? fileSystem.remove(allocatedScratchFolder, { recursive: true }).pipe(Effect.ignore)
              : Effect.void;

          const targetDir = targetWorktreePath ?? targetProject.workspaceRoot;
          yield* fileSystem
            .makeDirectory(targetDir, { recursive: true })
            .pipe(
              Effect.tapError(cleanupAllocatedFolder),
              Effect.mapError(fail("Target project folder could not be prepared.")),
            );

          const shouldRelocateFiles =
            sourceIsScratch &&
            thread.worktreePath !== null &&
            scratchRoot !== undefined &&
            (yield* realPath(path.dirname(thread.worktreePath))) ===
              (yield* realPath(scratchRoot)) &&
            (yield* realPath(thread.worktreePath)) !== (yield* realPath(targetDir));

          if (shouldRelocateFiles && thread.worktreePath !== null) {
            const occupants = yield* Effect.flatten(
              threads.readShellSnapshot({ worktreePath: thread.worktreePath }),
            ).pipe(
              Effect.tapError(cleanupAllocatedFolder),
              Effect.mapError(fail("Could not check other threads sharing this folder.")),
            );
            const sharedWithOtherThreads = [
              ...occupants.threads,
              ...occupants.archivedThreads,
            ].some((candidate) => !moveSet.has(candidate.id));
            movedFilesCount = yield* relocateDirectoryContents({
              fileSystem,
              path,
              sourceDir: thread.worktreePath,
              targetDir,
              mode: sharedWithOtherThreads ? "copy" : "move",
            }).pipe(
              Effect.tapError(cleanupAllocatedFolder),
              Effect.mapError(fail("Could not move files to the target project folder.")),
            );
          }

          yield* scheduledTasks
            .moveThreadTasks({ threadIds: [...moveSet.keys()], projectId: targetProject.id })
            .pipe(
              Effect.tapError(cleanupAllocatedFolder),
              Effect.mapError(fail("Could not move the thread's scheduled tasks.")),
            );

          const resolvedTargetDir = yield* realPath(targetDir);
          for (const candidate of moveSet.values()) {
            const previousCwd =
              candidate.worktreePath ?? Option.getOrUndefined(sourceProject)?.workspaceRoot;
            const workspaceChanged =
              previousCwd === undefined
                ? true
                : (yield* realPath(previousCwd)) !== resolvedTargetDir;
            const commandId = CommandId.make(`thread-project-move:${yield* randomId}`);
            yield* threads
              .dispatch({
                type: "thread.project.move",
                commandId,
                threadId: candidate.id,
                projectId: targetProject.id,
                worktreePath: targetWorktreePath,
                branch: targetBranch,
                workspaceChanged,
              })
              .pipe(
                Effect.tapError(
                  candidate.id === thread.id ? cleanupAllocatedFolder : () => Effect.void,
                ),
                Effect.mapError(fail(`Could not move "${candidate.title}". Try again.`)),
              );
          }

          return { projectId: targetProject.id, movedFilesCount };
        }),
      );
    },
  );

  return ThreadProjectMove.of({ move });
});

export const layer = Layer.effect(ThreadProjectMove, make);
