import * as NodeOS from "node:os";

import {
  CommandId,
  normalizeManagedProjectIds,
  OrchestratorMcpFailure,
  PROJECT_ACTION_REQUEST_UNAPPROVED_NOTE,
  ProjectActionRequestError,
  ProjectId,
  THREAD_MANAGED_PROJECTS_MAX,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2InternalCommand,
  type OrchestrationV2TurnItem,
  type Project,
  type ProjectActionOrganizeMode,
  type ProjectActionRequestAnswerInput,
  type ProjectCreatePayload,
} from "@zerocode/contracts";
import * as HostProcess from "@zerocode/shared/HostProcess";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "./ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "./ProjectCloneTracker.ts";
import { mutateProjectWithClone } from "./ProjectMutation.ts";
import * as ProjectService from "./ProjectService.ts";

type ProjectActionRequestItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "project_action_request" }
>;
type ProjectActionRecordCommand = Extract<
  OrchestrationV2InternalCommand,
  { readonly type: "project_action_request.record" }
>;
type ProjectActionAnswer = ProjectActionRequestAnswerInput["answer"];
type ProjectServiceError = Effect.Error<
  ReturnType<ProjectService.ProjectService["Service"]["create"]>
>;

const POLL_INTERVAL_MS = 250;
const DEFAULT_TIMEOUT_MS = 60 * 60 * 1_000;

function stablePart(value: string): string {
  return encodeURIComponent(value);
}

function sameOrParentPath(
  pathService: Path.Path,
  platform: NodeJS.Platform,
  candidate: string,
  protectedPath: string,
): boolean {
  const a = pathService.resolve(candidate);
  const b = pathService.resolve(protectedPath);
  const normalizeCase =
    platform === "win32" ? (value: string) => value.toLowerCase() : (value: string) => value;
  const na = normalizeCase(a);
  const nb = normalizeCase(b);
  if (na === nb) return true;
  const rel = pathService.relative(na, nb);
  return rel !== "" && !rel.startsWith("..") && !pathService.isAbsolute(rel);
}

function unapprovedStatus(
  status: ProjectActionRequestItem["actionStatus"] | "timed_out",
): keyof typeof PROJECT_ACTION_REQUEST_UNAPPROVED_NOTE {
  return status === "declined" || status === "timed_out" ? status : "cancelled";
}

function mapProjectError(
  error: ProjectServiceError,
  options?: { readonly conflictAsWorkspaceConflict?: boolean },
): ProjectActionRequestError {
  switch (error._tag) {
    case "ProjectConflictError":
      return new ProjectActionRequestError({
        reason: options?.conflictAsWorkspaceConflict ? "workspace_conflict" : "execution_failed",
        cause: error,
      });
    case "ProjectInvalidError":
      return new ProjectActionRequestError({ reason: "invalid_input", cause: error });
    case "ProjectNotFoundError":
      return new ProjectActionRequestError({ reason: "project_not_found", cause: error });
    case "ProjectNotEmptyError":
    case "ProjectOperationError":
      return new ProjectActionRequestError({ reason: "execution_failed", cause: error });
  }
}

export interface RequestProjectCreateInput {
  readonly title: ProjectCreatePayload["title"];
  readonly workspaceRoot?: ProjectCreatePayload["workspaceRoot"] | undefined;
  readonly createWorkspaceRootIfMissing?: boolean | undefined;
  readonly attachToThread?: boolean | undefined;
  readonly reason?: string | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface RequestProjectCreateResult {
  readonly project: Project;
  readonly commitError?: string | undefined;
  readonly attachedToThread: boolean;
  readonly managedProjectIds: ReadonlyArray<ProjectId>;
}

export interface RequestProjectDeleteInput {
  readonly projectId: ProjectId;
  readonly reason?: string | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface RequestProjectDeleteResult {
  readonly project: Project;
  readonly detachedFromThread: boolean;
  readonly deletedFilesOnDisk: boolean;
}

export interface RequestOrganizeSuperProjectInput {
  readonly mode?: ProjectActionOrganizeMode | undefined;
  readonly title?: string | undefined;
  readonly primaryProjectId?: ProjectId | undefined;
  readonly addProjectIds?: ReadonlyArray<ProjectId> | undefined;
  readonly removeProjectIds?: ReadonlyArray<ProjectId> | undefined;
  readonly managedProjectIds?: ReadonlyArray<ProjectId> | undefined;
  readonly reason?: string | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface RequestOrganizeSuperProjectResult {
  readonly status: "completed" | "declined" | "cancelled" | "timed_out";
  readonly mode: ProjectActionOrganizeMode;
  readonly threadId?: ThreadId | undefined;
  readonly link?: string | undefined;
  readonly title?: string | undefined;
  readonly primaryProjectId?: ProjectId | undefined;
  readonly managedProjectIds?: ReadonlyArray<ProjectId> | undefined;
  readonly note?: string | undefined;
}

export class ProjectActionRequests extends Context.Service<
  ProjectActionRequests,
  {
    readonly requestCreate: (
      scope: McpInvocationContext.McpInvocationScope,
      input: RequestProjectCreateInput,
    ) => Effect.Effect<RequestProjectCreateResult, OrchestratorMcpFailure>;
    readonly requestDelete: (
      scope: McpInvocationContext.McpInvocationScope,
      input: RequestProjectDeleteInput,
    ) => Effect.Effect<RequestProjectDeleteResult, OrchestratorMcpFailure>;
    readonly requestOrganizeSuperProject: (
      scope: McpInvocationContext.McpInvocationScope,
      input: RequestOrganizeSuperProjectInput,
    ) => Effect.Effect<RequestOrganizeSuperProjectResult, OrchestratorMcpFailure>;
    readonly answer: (
      input: ProjectActionRequestAnswerInput,
    ) => Effect.Effect<void, ProjectActionRequestError>;
  }
>()("zerocode/project/ProjectActionRequests") {}

const make = Effect.gen(function* () {
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
  const projects = yield* ProjectService.ProjectService;
  const clones = yield* ProjectCloneTracker.ProjectCloneTracker;
  const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;

  const answerLock = yield* Semaphore.make(1);
  const resolutionWaiters = new Map<TurnItemId, Deferred.Deferred<void>>();

  const wakeResolutionWaiter = (turnItemId: TurnItemId) => {
    const waiter = resolutionWaiters.get(turnItemId);
    if (waiter === undefined) return Effect.void;
    return Deferred.succeed(waiter, undefined).pipe(Effect.asVoid, Effect.ignore);
  };

  const loadProjectForMcp = (
    projectId: ProjectId,
    messages: { readonly readFailed: string; readonly notFound: string },
  ) =>
    projects.getById(projectId).pipe(
      Effect.mapError(
        () =>
          new OrchestratorMcpFailure({ code: "orchestration_error", message: messages.readFailed }),
      ),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(
              new OrchestratorMcpFailure({ code: "invalid_request", message: messages.notFound }),
            ),
          onSome: Effect.succeed,
        }),
      ),
    );

  const requireProjectForAnswer = (projectId: ProjectId) =>
    projects.getById(projectId).pipe(
      Effect.mapError(
        (cause) => new ProjectActionRequestError({ reason: "execution_failed", cause }),
      ),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(new ProjectActionRequestError({ reason: "project_not_found" })),
          onSome: Effect.succeed,
        }),
      ),
    );

  const loadActiveThreadRun = Effect.fn("ProjectActionRequests.loadActiveThreadRun")(function* (
    scope: McpInvocationContext.McpInvocationScope,
    actionLabel: string,
  ) {
    if (scope.thread === undefined) {
      return yield* new OrchestratorMcpFailure({
        code: "thread_credential_required",
        message: `${actionLabel} requires a live ZeroCode thread session.`,
      });
    }
    const threadId = scope.thread.threadId;
    const projection = yield* threadManagement
      .getThreadRecords(threadId, ["runs"], { messageRoles: [] })
      .pipe(
        Effect.mapError(
          () =>
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "Could not read the active thread.",
            }),
        ),
      );
    if (projection.thread.deletedAt !== null) {
      return yield* new OrchestratorMcpFailure({
        code: "thread_not_found",
        message: "The calling thread was not found.",
      });
    }
    const run = ThreadManagementService.latestActiveRun(projection);
    if (
      run === undefined ||
      run.rootNodeId === null ||
      run.providerInstanceId !== scope.thread.providerInstanceId
    ) {
      return yield* new OrchestratorMcpFailure({
        code: "parent_not_active",
        message: `${actionLabel} requires an active run owned by this MCP provider session.`,
      });
    }
    return {
      thread: projection.thread,
      threadId,
      runId: run.id,
      nodeId: run.rootNodeId,
    };
  });

  const waitForCardResolution = Effect.fn("ProjectActionRequests.waitForCardResolution")(function* (
    scope: McpInvocationContext.McpInvocationScope,
    card: Omit<ProjectActionRecordCommand, "type" | "commandId" | "actionStatus">,
    timeoutMs: number | undefined,
  ) {
    const key = `${card.runId}:${yield* random.uuidV4()}`;
    const record = (actionStatus: "pending" | "cancelled") =>
      threadManagement
        .dispatch({
          ...card,
          type: "project_action_request.record",
          commandId: CommandId.make(
            `command:mcp:${stablePart(scope.requestNamespace)}:project-action:${stablePart(key)}:${actionStatus}`,
          ),
          actionStatus,
        })
        .pipe(
          Effect.mapError(
            () =>
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "Could not record the project confirmation popup.",
              }),
          ),
        );

    const closeCard = record("cancelled").pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not close a project action request card", {
          error: error.message,
        }),
      ),
    );

    const resolved = yield* Effect.acquireUseRelease(
      Effect.gen(function* () {
        const wake = yield* Deferred.make<void>();
        resolutionWaiters.set(card.turnItemId, wake);
        yield* record("pending").pipe(
          Effect.onError(() =>
            Effect.sync(() => {
              resolutionWaiters.delete(card.turnItemId);
            }),
          ),
        );
        return wake;
      }),
      (wake) =>
        Effect.gen(function* () {
          while (true) {
            const projection = yield* threadManagement
              .getThreadRecords(card.threadId, ["runs", "turnItems"], {
                turnItemTypes: ["project_action_request"],
                messageRoles: [],
              })
              .pipe(
                Effect.mapError(
                  () =>
                    new OrchestratorMcpFailure({
                      code: "orchestration_error",
                      message: "Unable to read the project confirmation popup state.",
                    }),
                ),
              );
            const item = projection.turnItems.find((candidate) => candidate.id === card.turnItemId);
            if (item?.type === "project_action_request" && item.actionStatus !== "pending") {
              return item;
            }
            const current = projection.runs.find((candidate) => candidate.id === card.runId);
            if (
              current === undefined ||
              ThreadManagementService.isTerminalRunStatus(current.status) ||
              current.rootNodeId !== card.nodeId
            ) {
              yield* record("cancelled");
              return undefined;
            }
            yield* Deferred.await(wake).pipe(
              Effect.timeoutOption(Duration.millis(POLL_INTERVAL_MS)),
            );
          }
        }).pipe(
          Effect.timeoutOption(
            Duration.millis(Math.min(timeoutMs ?? DEFAULT_TIMEOUT_MS, DEFAULT_TIMEOUT_MS)),
          ),
        ),
      (_, exit) =>
        Effect.sync(() => {
          resolutionWaiters.delete(card.turnItemId);
        }).pipe(
          Effect.andThen(
            Exit.isSuccess(exit) && Option.isSome(exit.value) ? Effect.void : closeCard,
          ),
        ),
    );

    if (Option.isSome(resolved) && resolved.value !== undefined) {
      return { status: resolved.value.actionStatus, item: resolved.value };
    }
    const finalItem = yield* threadManagement
      .getThreadRecords(card.threadId, ["turnItems"], {
        turnItemTypes: ["project_action_request"],
        messageRoles: [],
      })
      .pipe(
        Effect.map((records) =>
          records.turnItems.find(
            (candidate): candidate is ProjectActionRequestItem =>
              candidate.type === "project_action_request" && candidate.id === card.turnItemId,
          ),
        ),
        Effect.orElseSucceed(() => undefined),
      );
    if (
      finalItem !== undefined &&
      (finalItem.actionStatus === "approved" || finalItem.actionStatus === "declined")
    ) {
      return { status: finalItem.actionStatus, item: finalItem };
    }
    const status: "cancelled" | "timed_out" = Option.isSome(resolved) ? "cancelled" : "timed_out";
    return { status, item: finalItem };
  });

  const requestCreate: ProjectActionRequests["Service"]["requestCreate"] = Effect.fn(
    "ProjectActionRequests.requestCreate",
  )(function* (scope, input) {
    const { thread, threadId, runId, nodeId } = yield* loadActiveThreadRun(
      scope,
      "Creating a project",
    );
    const isSubagent = thread.lineage?.relationshipToParent === "subagent";
    const currentManaged = normalizeManagedProjectIds(thread.managedProjectIds, thread.projectId);
    const defaultAttach =
      !isSubagent &&
      (input.attachToThread ?? currentManaged.length > 0) &&
      currentManaged.length < THREAD_MANAGED_PROJECTS_MAX;
    if (input.attachToThread === true && isSubagent) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "Subagent threads cannot attach Super Project subprojects.",
      });
    }
    const turnItemId = TurnItemId.make(
      `turn-item:project-action:${stablePart(threadId)}:${stablePart(yield* random.uuidV4())}`,
    );
    const outcome = yield* waitForCardResolution(
      scope,
      {
        threadId,
        runId,
        nodeId,
        turnItemId,
        actionKind: "create_project",
        ...(input.reason === undefined ? {} : { reason: input.reason }),
        proposedTitle: input.title,
        ...(input.workspaceRoot === undefined
          ? {}
          : { proposedWorkspaceRoot: input.workspaceRoot }),
        ...(input.createWorkspaceRootIfMissing === undefined
          ? {}
          : { proposedCreateIfMissing: input.createWorkspaceRootIfMissing }),
        proposedAttachToThread: defaultAttach,
        managedProjectsRoot: folders.namedProjectsRoot,
      },
      input.timeoutMs,
    );
    if (outcome.status !== "approved" || outcome.item?.resultProjectId === undefined) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: PROJECT_ACTION_REQUEST_UNAPPROVED_NOTE[unapprovedStatus(outcome.status)],
      });
    }
    const createdProject = yield* loadProjectForMcp(outcome.item.resultProjectId, {
      readFailed: "The project was created, but could not be reloaded.",
      notFound: "The created project could not be found.",
    });
    const updatedThread = yield* threadManagement
      .getThreadShell(threadId)
      .pipe(Effect.orElseSucceed(() => null));
    return {
      project: createdProject,
      ...(outcome.item.resultCommitError === undefined
        ? {}
        : { commitError: outcome.item.resultCommitError }),
      attachedToThread: outcome.item.resultAttachedToThread === true,
      managedProjectIds: updatedThread?.managedProjectIds ?? currentManaged,
    };
  });

  const requestDelete: ProjectActionRequests["Service"]["requestDelete"] = Effect.fn(
    "ProjectActionRequests.requestDelete",
  )(function* (scope, input) {
    const { thread, threadId, runId, nodeId } = yield* loadActiveThreadRun(
      scope,
      "Deleting a project",
    );
    if (yield* folders.isScratchProject(input.projectId)) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message:
          '"No project" is the built-in scratch project and cannot be deleted through MCP. The user can remove it in Settings.',
      });
    }
    if (thread.projectId === input.projectId) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message:
          "The active thread's primary project cannot be deleted from inside this thread. Switch to another thread first.",
      });
    }
    const targetProject = yield* loadProjectForMcp(input.projectId, {
      readFailed: "Could not read the project to delete.",
      notFound: "The project was not found.",
    });
    const snapshot = yield* threadManagement
      .getShellSnapshot({ projectId: input.projectId })
      .pipe(Effect.orElseSucceed(() => ({ threads: [], archivedThreads: [] })));
    const targetThreadCount = snapshot.threads.length + snapshot.archivedThreads.length;
    const currentManaged = normalizeManagedProjectIds(thread.managedProjectIds, thread.projectId);
    const turnItemId = TurnItemId.make(
      `turn-item:project-action:${stablePart(threadId)}:${stablePart(yield* random.uuidV4())}`,
    );
    const outcome = yield* waitForCardResolution(
      scope,
      {
        threadId,
        runId,
        nodeId,
        turnItemId,
        actionKind: "delete_project",
        ...(input.reason === undefined ? {} : { reason: input.reason }),
        targetProjectId: targetProject.id,
        targetProjectTitle: targetProject.title,
        targetWorkspaceRoot: targetProject.workspaceRoot,
        targetIsManagedInThread: currentManaged.includes(input.projectId),
        targetThreadCount,
      },
      input.timeoutMs,
    );
    if (outcome.status !== "approved") {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: PROJECT_ACTION_REQUEST_UNAPPROVED_NOTE[unapprovedStatus(outcome.status)],
      });
    }
    const deleted = yield* projects
      .getById(input.projectId, { includeDeleted: true })
      .pipe(Effect.orElseSucceed(Option.none));
    return {
      project: Option.getOrElse(deleted, () => targetProject),
      detachedFromThread: outcome.item?.resultDetachedFromThread === true,
      deletedFilesOnDisk: outcome.item?.resultDeletedFilesOnDisk === true,
    };
  });

  const requestOrganizeSuperProject: ProjectActionRequests["Service"]["requestOrganizeSuperProject"] =
    Effect.fn("ProjectActionRequests.requestOrganizeSuperProject")(function* (scope, input) {
      const { thread, threadId, runId, nodeId } = yield* loadActiveThreadRun(
        scope,
        "Organizing a Super Project",
      );
      if (thread.lineage?.relationshipToParent === "subagent") {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Subagent threads cannot create or organize Super Projects.",
        });
      }
      const mode: ProjectActionOrganizeMode = input.mode ?? "current_thread";
      const primaryProjectId =
        mode === "new_thread" ? (input.primaryProjectId ?? thread.projectId) : thread.projectId;
      const primaryProject = yield* loadProjectForMcp(primaryProjectId, {
        readFailed: "Could not read the primary project.",
        notFound: "The primary project was not found.",
      });
      if (mode === "new_thread" && (yield* folders.isScratchProject(primaryProjectId))) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            'A new Super Project needs a real primary project, not the built-in "No project" workspace.',
        });
      }

      const existingManaged =
        mode === "current_thread"
          ? normalizeManagedProjectIds(thread.managedProjectIds, primaryProjectId)
          : [];
      const removeSet = new Set(input.removeProjectIds ?? []);
      const rawManaged =
        input.managedProjectIds !== undefined
          ? [...input.managedProjectIds]
          : [...existingManaged.filter((id) => !removeSet.has(id)), ...(input.addProjectIds ?? [])];
      const proposedManagedProjectIds = normalizeManagedProjectIds(rawManaged, primaryProjectId);
      if (proposedManagedProjectIds.length > THREAD_MANAGED_PROJECTS_MAX) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `A Super Project can manage at most ${THREAD_MANAGED_PROJECTS_MAX} additional projects.`,
        });
      }
      for (const projectId of proposedManagedProjectIds) {
        yield* loadProjectForMcp(projectId, {
          readFailed: "Could not read one of the requested projects.",
          notFound: `Project ${projectId} was not found.`,
        });
        if (yield* folders.isScratchProject(projectId)) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: 'The built-in "No project" workspace cannot be added to a Super Project.',
          });
        }
      }

      const proposedTitle =
        input.title?.trim() ||
        (mode === "new_thread" ? `${primaryProject.title} Super Project` : thread.title);
      const turnItemId = TurnItemId.make(
        `turn-item:project-action:${stablePart(threadId)}:${stablePart(yield* random.uuidV4())}`,
      );
      const outcome = yield* waitForCardResolution(
        scope,
        {
          threadId,
          runId,
          nodeId,
          turnItemId,
          actionKind: "organize_super_project",
          ...(input.reason === undefined ? {} : { reason: input.reason }),
          organizeMode: mode,
          proposedTitle,
          proposedPrimaryProjectId: primaryProjectId,
          proposedManagedProjectIds,
        },
        input.timeoutMs,
      );
      if (outcome.status !== "approved" || outcome.item === undefined) {
        const status = unapprovedStatus(outcome.status);
        return {
          status,
          mode,
          note: PROJECT_ACTION_REQUEST_UNAPPROVED_NOTE[status],
        };
      }
      const resultThreadId = outcome.item.resultThreadId;
      const resultTitle = outcome.item.resultTitle ?? proposedTitle;
      const resolvedMode = outcome.item.organizeMode ?? mode;
      return {
        status: "completed",
        mode: resolvedMode,
        ...(resultThreadId === undefined
          ? {}
          : {
              threadId: resultThreadId,
              link: McpInvocationContext.threadLinkFor(scope, resultThreadId, resultTitle),
            }),
        title: resultTitle,
        ...(outcome.item.resultPrimaryProjectId === undefined
          ? {}
          : { primaryProjectId: outcome.item.resultPrimaryProjectId }),
        ...(outcome.item.resultManagedProjectIds === undefined
          ? {}
          : { managedProjectIds: outcome.item.resultManagedProjectIds }),
      };
    });

  const assertSafeToDeleteFromDisk = Effect.fn("ProjectActionRequests.assertSafeToDeleteFromDisk")(
    function* (targetProjectId: ProjectId, workspaceRoot: string) {
      const resolved = pathService.resolve(workspaceRoot);
      if (pathService.parse(resolved).root === resolved) {
        return yield* new ProjectActionRequestError({ reason: "unsafe_disk_delete" });
      }
      const platform = yield* HostProcess.Platform;
      const scratchRootOption = yield* folders.scratchRoot;
      const protectedRoots = [
        NodeOS.homedir(),
        config.baseDir,
        folders.namedProjectsRoot,
        ...(Option.isSome(scratchRootOption) ? [scratchRootOption.value] : []),
      ];
      for (const protectedPath of protectedRoots) {
        if (sameOrParentPath(pathService, platform, resolved, protectedPath)) {
          return yield* new ProjectActionRequestError({ reason: "unsafe_disk_delete" });
        }
      }
      const allProjects = yield* projects
        .listShells()
        .pipe(
          Effect.mapError(
            (cause) => new ProjectActionRequestError({ reason: "execution_failed", cause }),
          ),
        );
      for (const other of allProjects) {
        if (other.id === targetProjectId) continue;
        if (sameOrParentPath(pathService, platform, resolved, other.workspaceRoot)) {
          return yield* new ProjectActionRequestError({ reason: "unsafe_disk_delete" });
        }
      }
    },
  );

  const detachProjectFromThreads = Effect.fn("ProjectActionRequests.detachProjectFromThreads")(
    function* (projectId: ProjectId, callerThreadId: ThreadId) {
      const snapshot = yield* threadManagement
        .getShellSnapshot()
        .pipe(Effect.orElseSucceed(() => ({ threads: [], archivedThreads: [] })));
      let detachedFromCaller = false;
      for (const shell of [...snapshot.threads, ...snapshot.archivedThreads]) {
        if (shell.deletedAt !== null) continue;
        const current = normalizeManagedProjectIds(shell.managedProjectIds, shell.projectId);
        if (!current.includes(projectId)) continue;
        yield* threadManagement
          .dispatch({
            type: "thread.managed-projects.set",
            commandId: CommandId.make(
              `project-action:detach:${stablePart(shell.id)}:${stablePart(projectId)}:${yield* random.uuidV4()}`,
            ),
            threadId: shell.id,
            managedProjectIds: current.filter((id) => id !== projectId),
          })
          .pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                if (shell.id === callerThreadId) detachedFromCaller = true;
              }),
            ),
            Effect.catch((error) =>
              Effect.logWarning("Could not detach deleted project from thread", {
                threadId: shell.id,
                projectId,
                error: String(error),
              }),
            ),
          );
      }
      return detachedFromCaller;
    },
  );

  const recordResolution = (
    item: ProjectActionRequestItem,
    patch: Partial<ProjectActionRecordCommand> & {
      readonly actionStatus: "approved" | "declined";
    },
  ) => {
    const {
      id: _id,
      threadId: _threadId,
      runId: _runId,
      nodeId: _nodeId,
      providerThreadId: _providerThreadId,
      providerTurnId: _providerTurnId,
      nativeItemRef: _nativeItemRef,
      parentItemId: _parentItemId,
      ordinal: _ordinal,
      type: _type,
      status: _status,
      title: _title,
      startedAt: _startedAt,
      updatedAt: _updatedAt,
      completedAt: _completedAt,
      ...payloadFields
    } = item;
    return threadManagement
      .dispatch({
        ...payloadFields,
        ...patch,
        type: "project_action_request.record",
        commandId: CommandId.make(`project-action:${item.id}:${patch.actionStatus}`),
        threadId: item.threadId,
        runId: item.runId!,
        nodeId: item.nodeId!,
        turnItemId: item.id,
      })
      .pipe(
        Effect.tap(() => wakeResolutionWaiter(item.id)),
        Effect.mapError(
          (cause) => new ProjectActionRequestError({ reason: "record_failed", cause }),
        ),
      );
  };

  const executeApproveCreate = Effect.fn("ProjectActionRequests.executeApproveCreate")(function* (
    thread: OrchestrationV2AppThread,
    item: ProjectActionRequestItem,
    answer: Extract<ProjectActionAnswer, { readonly type: "approve_create" }>,
  ) {
    if (item.actionKind !== "create_project") {
      return yield* new ProjectActionRequestError({ reason: "action_mismatch" });
    }
    const { title, workspaceMode, workspaceRoot, createWorkspaceRootIfMissing, attachToThread } =
      answer;
    const isSubagent = thread.lineage?.relationshipToParent === "subagent";
    const existingManaged = normalizeManagedProjectIds(thread.managedProjectIds, thread.projectId);
    if (attachToThread && !isSubagent && existingManaged.length >= THREAD_MANAGED_PROJECTS_MAX) {
      return yield* new ProjectActionRequestError({ reason: "too_many_projects" });
    }

    let createdProjectId: ProjectId;
    let createdWorkspaceRoot: string;
    let commitError: string | undefined;
    if (workspaceMode === "managed") {
      const created = yield* folders
        .createNamedProject({ name: title })
        .pipe(
          Effect.mapError(
            (cause) => new ProjectActionRequestError({ reason: "execution_failed", cause }),
          ),
        );
      createdProjectId = created.projectId;
      createdWorkspaceRoot = created.workspaceRoot;
      commitError = created.commitError;
    } else {
      if (workspaceRoot === undefined || workspaceRoot.trim().length === 0) {
        return yield* new ProjectActionRequestError({ reason: "workspace_required" });
      }
      const commandId = CommandId.make(`project-action:create:${yield* random.uuidV4()}`);
      const created = yield* projects
        .create({
          commandId,
          projectId: ProjectId.make(commandId),
          title,
          workspaceRoot,
          ...(createWorkspaceRootIfMissing === undefined ? {} : { createWorkspaceRootIfMissing }),
        })
        .pipe(
          Effect.mapError((error) => mapProjectError(error, { conflictAsWorkspaceConflict: true })),
        );
      createdProjectId = created.id;
      createdWorkspaceRoot = created.workspaceRoot;
    }

    let attached = false;
    if (attachToThread && !isSubagent) {
      const nextManaged = normalizeManagedProjectIds(
        [...existingManaged, createdProjectId],
        thread.projectId,
      );
      yield* threadManagement
        .dispatch({
          type: "thread.managed-projects.set",
          commandId: CommandId.make(
            `project-action:attach:${stablePart(item.threadId)}:${stablePart(createdProjectId)}`,
          ),
          threadId: item.threadId,
          managedProjectIds: nextManaged,
        })
        .pipe(
          Effect.mapError(
            (cause) => new ProjectActionRequestError({ reason: "execution_failed", cause }),
          ),
        );
      attached = nextManaged.includes(createdProjectId);
    }

    yield* recordResolution(item, {
      actionStatus: "approved",
      resultProjectId: createdProjectId,
      resultTitle: title,
      resultWorkspaceRoot: createdWorkspaceRoot,
      resultAttachedToThread: attached,
      ...(commitError === undefined ? {} : { resultCommitError: commitError }),
    });
  });

  const executeApproveDelete = Effect.fn("ProjectActionRequests.executeApproveDelete")(function* (
    thread: OrchestrationV2AppThread,
    item: ProjectActionRequestItem,
    answer: Extract<ProjectActionAnswer, { readonly type: "approve_delete" }>,
  ) {
    if (item.actionKind !== "delete_project" || item.targetProjectId === undefined) {
      return yield* new ProjectActionRequestError({ reason: "action_mismatch" });
    }
    const targetProjectId = item.targetProjectId;
    if (yield* folders.isScratchProject(targetProjectId)) {
      return yield* new ProjectActionRequestError({ reason: "scratch_protected" });
    }
    if (thread.projectId === targetProjectId) {
      return yield* new ProjectActionRequestError({ reason: "primary_protected" });
    }
    const existingProject = yield* requireProjectForAnswer(targetProjectId);
    const targetWorkspaceRoot = existingProject.workspaceRoot;
    if (answer.deleteFilesOnDisk) {
      yield* assertSafeToDeleteFromDisk(targetProjectId, targetWorkspaceRoot);
    }
    const detachedFromThread = yield* detachProjectFromThreads(targetProjectId, item.threadId);
    yield* mutateProjectWithClone(projects, clones, {
      type: "project.delete",
      commandId: CommandId.make(
        `project-action:delete:${stablePart(targetProjectId)}:${yield* random.uuidV4()}`,
      ),
      projectId: targetProjectId,
      force: true,
    }).pipe(Effect.mapError((error) => mapProjectError(error)));

    let deletedFilesOnDisk = false;
    if (answer.deleteFilesOnDisk) {
      yield* fileSystem
        .remove(pathService.resolve(targetWorkspaceRoot), { recursive: true, force: true })
        .pipe(
          Effect.mapError(
            (cause) => new ProjectActionRequestError({ reason: "execution_failed", cause }),
          ),
        );
      deletedFilesOnDisk = true;
    }

    yield* recordResolution(item, {
      actionStatus: "approved",
      resultProjectId: targetProjectId,
      resultTitle: existingProject.title,
      resultWorkspaceRoot: targetWorkspaceRoot,
      resultDetachedFromThread: detachedFromThread,
      resultDeletedFilesOnDisk: deletedFilesOnDisk,
    });
  });

  const executeApproveOrganize = Effect.fn("ProjectActionRequests.executeApproveOrganize")(
    function* (
      thread: OrchestrationV2AppThread,
      item: ProjectActionRequestItem,
      answer: Extract<ProjectActionAnswer, { readonly type: "approve_organize" }>,
    ) {
      if (item.actionKind !== "organize_super_project") {
        return yield* new ProjectActionRequestError({ reason: "action_mismatch" });
      }
      const { mode, title, managedProjectIds } = answer;
      const primaryProjectId =
        mode === "new_thread"
          ? (answer.primaryProjectId ?? item.proposedPrimaryProjectId ?? thread.projectId)
          : thread.projectId;
      const primaryProject = yield* requireProjectForAnswer(primaryProjectId);
      if (mode === "new_thread" && (yield* folders.isScratchProject(primaryProjectId))) {
        return yield* new ProjectActionRequestError({ reason: "scratch_protected" });
      }
      const normalizedManaged = normalizeManagedProjectIds(managedProjectIds, primaryProjectId);
      if (normalizedManaged.length > THREAD_MANAGED_PROJECTS_MAX) {
        return yield* new ProjectActionRequestError({ reason: "too_many_projects" });
      }
      for (const projectId of normalizedManaged) {
        yield* requireProjectForAnswer(projectId);
        if (yield* folders.isScratchProject(projectId)) {
          return yield* new ProjectActionRequestError({ reason: "scratch_protected" });
        }
      }

      if (mode === "current_thread") {
        if (thread.lineage?.relationshipToParent === "subagent") {
          return yield* new ProjectActionRequestError({ reason: "invalid_input" });
        }
        yield* threadManagement
          .dispatch({
            type: "thread.managed-projects.set",
            commandId: CommandId.make(
              `project-action:organize:${stablePart(item.threadId)}:${yield* random.uuidV4()}`,
            ),
            threadId: item.threadId,
            managedProjectIds: normalizedManaged,
          })
          .pipe(
            Effect.mapError(
              (cause) => new ProjectActionRequestError({ reason: "execution_failed", cause }),
            ),
          );
        const nextTitle = title?.trim();
        if (nextTitle && nextTitle !== thread.title) {
          yield* threadManagement
            .dispatch({
              type: "thread.metadata.update",
              commandId: CommandId.make(
                `project-action:rename:${stablePart(item.threadId)}:${yield* random.uuidV4()}`,
              ),
              threadId: item.threadId,
              title: nextTitle,
            })
            .pipe(
              Effect.mapError(
                (cause) => new ProjectActionRequestError({ reason: "execution_failed", cause }),
              ),
            );
        }
        yield* recordResolution(item, {
          actionStatus: "approved",
          organizeMode: "current_thread",
          resultThreadId: item.threadId,
          resultTitle: nextTitle || thread.title,
          resultPrimaryProjectId: primaryProjectId,
          resultManagedProjectIds: normalizedManaged,
        });
        return;
      }

      const resolvedTitle =
        title?.trim() || item.proposedTitle || `${primaryProject.title} Super Project`;
      const launchCommandId = CommandId.make(
        `project-action:super-launch:${yield* random.uuidV4()}`,
      );
      const launched = yield* threadLaunch
        .launch({
          commandId: launchCommandId,
          threadId: ThreadId.make(launchCommandId),
          projectId: primaryProjectId,
          managedProjectIds: normalizedManaged,
          title: resolvedTitle,
          titleRenamed: true,
          modelSelection: thread.modelSelection,
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          workspaceStrategy: { type: "root" },
          createdBy: "user",
          creationSource: "web",
        })
        .pipe(
          Effect.mapError(
            (cause) => new ProjectActionRequestError({ reason: "execution_failed", cause }),
          ),
        );
      yield* recordResolution(item, {
        actionStatus: "approved",
        organizeMode: "new_thread",
        resultThreadId: launched.threadId,
        resultTitle: launched.projection.thread.title,
        resultPrimaryProjectId: launched.projection.thread.projectId,
        resultManagedProjectIds: launched.projection.thread.managedProjectIds ?? normalizedManaged,
      });
    },
  );

  const answer: ProjectActionRequests["Service"]["answer"] = Effect.fn(
    "ProjectActionRequests.answer",
  )(function* (input) {
    yield* Effect.annotateCurrentSpan({
      "orchestration_v2.thread_id": input.threadId,
      "project_action_request.answer": input.answer.type,
    });
    const records = yield* threadManagement
      .getThreadRecords(input.threadId, ["runs", "turnItems"], {
        turnItemTypes: ["project_action_request"],
        messageRoles: [],
      })
      .pipe(
        Effect.mapError((cause) => new ProjectActionRequestError({ reason: "load_failed", cause })),
      );
    const item = records.turnItems.find((candidate) => candidate.id === input.turnItemId);
    if (item?.type !== "project_action_request" || item.runId === null || item.nodeId === null) {
      return yield* new ProjectActionRequestError({ reason: "not_found" });
    }
    if (item.actionStatus !== "pending") {
      return yield* new ProjectActionRequestError({ reason: "already_answered" });
    }
    const run = records.runs.find((candidate) => candidate.id === item.runId);
    if (run === undefined || ThreadManagementService.isTerminalRunStatus(run.status)) {
      return yield* new ProjectActionRequestError({ reason: "agent_stopped" });
    }

    switch (input.answer.type) {
      case "decline":
        yield* recordResolution(item, { actionStatus: "declined" });
        return;
      case "approve_create":
        yield* executeApproveCreate(records.thread, item, input.answer);
        return;
      case "approve_delete":
        yield* executeApproveDelete(records.thread, item, input.answer);
        return;
      case "approve_organize":
        yield* executeApproveOrganize(records.thread, item, input.answer);
        return;
    }
  }, answerLock.withPermits(1));

  return ProjectActionRequests.of({
    requestCreate,
    requestDelete,
    requestOrganizeSuperProject,
    answer,
  });
});

export const layer = Layer.effect(ProjectActionRequests, make);
