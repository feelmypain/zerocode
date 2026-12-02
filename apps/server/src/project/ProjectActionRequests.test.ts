import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2TurnItem,
  type Project as ProjectRecord,
} from "@zerocode/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "./ManagedProjectFolders.ts";
import * as ProjectActionRequests from "./ProjectActionRequests.ts";
import * as ProjectCloneTracker from "./ProjectCloneTracker.ts";
import * as ProjectService from "./ProjectService.ts";

const NOW_ISO = "2026-06-01T12:00:00.000Z";
const NOW = DateTime.makeUnsafe(NOW_ISO);
const ENV_ID = EnvironmentId.make("env-1");
const PROVIDER_INSTANCE_ID = ProviderInstanceId.make("codex");
const THREAD_ID = ThreadId.make("thread-main");
const RUN_ID = RunId.make("run-main");
const NODE_ID = NodeId.make("node-main");
const PRIMARY_PROJECT_ID = ProjectId.make("project:primary");
const API_PROJECT_ID = ProjectId.make("project:api");
const WEB_PROJECT_ID = ProjectId.make("project:web");
const SCRATCH_PROJECT_ID = ProjectId.make("project:scratch");

const scope: McpInvocationContext.McpInvocationScope = {
  environmentId: ENV_ID,
  requestNamespace: "provider-session:test",
  thread: {
    threadId: THREAD_ID,
    providerSessionId: "provider-session:test",
    providerInstanceId: PROVIDER_INSTANCE_ID,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const makeProject = (id: ProjectId, title: string, workspaceRoot: string): ProjectRecord => ({
  id,
  title,
  workspaceRoot,
  defaultModelSelection: null,
  scripts: [],
  createdAt: NOW_ISO,
  updatedAt: NOW_ISO,
  deletedAt: null,
});

const withHarness = <A, E>(
  body: (harness: {
    readonly service: ProjectActionRequests.ProjectActionRequests["Service"];
    readonly fs: FileSystem.FileSystem;
    readonly tempRoot: string;
    readonly projectsMap: Map<ProjectId, ProjectRecord>;
    readonly launched: Array<ThreadLaunch.ThreadLaunchInput>;
    readonly dispatched: Array<OrchestrationV2ServerCommand>;
    readonly waitForPendingItem: Effect.Effect<
      Extract<OrchestrationV2TurnItem, { readonly type: "project_action_request" }>
    >;
    readonly setRunStatus: (status: "running" | "completed" | "cancelled") => void;
    readonly getThread: () => OrchestrationV2AppThread;
  }) => Effect.Effect<A, E>,
  options: {
    readonly initialManagedProjectIds?: ReadonlyArray<ProjectId>;
    readonly subagent?: boolean;
    readonly extraProjects?: ReadonlyArray<{
      readonly id: ProjectId;
      readonly title: string;
      readonly dirName: string;
      readonly createDir?: boolean;
    }>;
  } = {},
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempRoot = yield* fs.makeTempDirectoryScoped({ prefix: "zc-project-action-" });
      const userDataDir = path.join(tempRoot, "userdata");
      const projectsRoot = path.join(userDataDir, "projects");
      const scratchRoot = path.join(userDataDir, "scratch");
      const primaryDir = path.join(tempRoot, "workspaces", "primary");
      const apiDir = path.join(tempRoot, "workspaces", "api");
      const webDir = path.join(tempRoot, "workspaces", "web");
      yield* fs.makeDirectory(projectsRoot, { recursive: true });
      yield* fs.makeDirectory(scratchRoot, { recursive: true });
      yield* fs.makeDirectory(primaryDir, { recursive: true });
      yield* fs.makeDirectory(apiDir, { recursive: true });
      yield* fs.makeDirectory(webDir, { recursive: true });

      const projectsMap = new Map<ProjectId, ProjectRecord>([
        [PRIMARY_PROJECT_ID, makeProject(PRIMARY_PROJECT_ID, "Primary", primaryDir)],
        [API_PROJECT_ID, makeProject(API_PROJECT_ID, "API", apiDir)],
        [WEB_PROJECT_ID, makeProject(WEB_PROJECT_ID, "Web", webDir)],
        [SCRATCH_PROJECT_ID, makeProject(SCRATCH_PROJECT_ID, "No project", scratchRoot)],
      ]);

      for (const extra of options.extraProjects ?? []) {
        const dir = path.join(tempRoot, "workspaces", extra.dirName);
        if (extra.createDir !== false) {
          yield* fs.makeDirectory(dir, { recursive: true });
        }
        projectsMap.set(extra.id, makeProject(extra.id, extra.title, dir));
      }

      let runStatus: "running" | "completed" | "cancelled" = "running";
      let thread: OrchestrationV2AppThread = {
        id: THREAD_ID,
        projectId: PRIMARY_PROJECT_ID,
        managedProjectIds: [...(options.initialManagedProjectIds ?? [])],
        title: "Main thread",
        titleRenamed: false,
        modelSelection: { instanceId: PROVIDER_INSTANCE_ID, model: "gpt-5" },
        runtimeMode: "auto",
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
        workspacePath: primaryDir,
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        activeRunId: RUN_ID,
        lineage: options.subagent
          ? {
              rootThreadId: ThreadId.make("parent-1"),
              parentThreadId: ThreadId.make("parent-1"),
              relationshipToParent: "subagent",
            }
          : {
              rootThreadId: THREAD_ID,
              parentThreadId: null,
              relationshipToParent: null,
            },
        ephemeral: false,
        archivedAt: null,
        deletedAt: null,
        createdAt: NOW,
        updatedAt: NOW,
        lastVisitedAt: NOW,
      } as unknown as OrchestrationV2AppThread;

      const items = new Map<
        TurnItemId,
        Extract<OrchestrationV2TurnItem, { readonly type: "project_action_request" }>
      >();
      const dispatched: Array<OrchestrationV2ServerCommand> = [];
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const eventBus = yield* PubSub.unbounded<unknown>();
      const pendingReady =
        yield* Deferred.make<
          Extract<OrchestrationV2TurnItem, { readonly type: "project_action_request" }>
        >();
      let createdCounter = 0;

      const makeProjection = () =>
        ({
          thread,
          runs: [
            {
              id: RUN_ID,
              threadId: THREAD_ID,
              status: runStatus,
              rootNodeId: NODE_ID,
              providerInstanceId: PROVIDER_INSTANCE_ID,
            },
          ],
          turnItems: [...items.values()],
          visibleTurnItems: [...items.values()].map((item) => ({
            item,
            visibility: "local" as const,
            sourceThreadId: THREAD_ID,
          })),
        }) as never;

      const layer = ProjectActionRequests.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            ServerConfig.layerTest(tempRoot, userDataDir).pipe(Layer.provide(NodeServices.layer)),
            Layer.mock(ProjectService.ProjectService)({
              listShells: () =>
                Effect.sync(() =>
                  [...projectsMap.values()].map((project) => ({
                    ...project,
                    repositoryIdentity: null,
                  })),
                ),
              getById: (id) => Effect.sync(() => Option.fromNullishOr(projectsMap.get(id))),
              create: (input) =>
                Effect.sync(() => {
                  createdCounter += 1;
                  const id = ProjectId.make(`project:created-${createdCounter}`);
                  const record = makeProject(id, input.title, input.workspaceRoot);
                  projectsMap.set(id, record);
                  return record;
                }),
              delete: (input) =>
                Effect.sync(() => {
                  const existing = projectsMap.get(input.projectId);
                  if (!existing) {
                    throw new Error(`Missing project ${input.projectId}`);
                  }
                  projectsMap.delete(input.projectId);
                  return existing;
                }),
            }),
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: projectsRoot,
              scratchRoot: Effect.succeedSome(scratchRoot),
              isScratchProject: (id) => Effect.succeed(id === SCRATCH_PROJECT_ID),
              createNamedProject: (input) =>
                Effect.gen(function* () {
                  createdCounter += 1;
                  const workspaceRoot = path.join(
                    projectsRoot,
                    `${input.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${createdCounter}`,
                  );
                  yield* fs.makeDirectory(workspaceRoot, { recursive: true }).pipe(Effect.orDie);
                  const projectId = ProjectId.make(`project:managed-${createdCounter}`);
                  const project = makeProject(projectId, input.name, workspaceRoot);
                  projectsMap.set(projectId, project);
                  return { projectId, workspaceRoot };
                }),
            }),
            Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({
              discard: () => Effect.void,
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              streamDomainEvents: Stream.fromPubSub(eventBus) as never,
              getThreadShell: () => Effect.sync(() => thread as never),
              getThreadRecords: () => Effect.sync(() => makeProjection()),
              getShellSnapshot: () =>
                Effect.sync(() => ({ threads: [thread], archivedThreads: [] }) as never),
              dispatch: (command) =>
                Effect.gen(function* () {
                  dispatched.push(command);
                  if (command.type === "project_action_request.record") {
                    const status =
                      command.actionStatus === "pending"
                        ? "waiting"
                        : command.actionStatus === "approved"
                          ? "completed"
                          : "cancelled";
                    const {
                      type: _type,
                      commandId: _commandId,
                      turnItemId: _turnItemId,
                      ...fields
                    } = command;
                    const next: Extract<
                      OrchestrationV2TurnItem,
                      { readonly type: "project_action_request" }
                    > = {
                      ...fields,
                      id: command.turnItemId,
                      providerThreadId: null,
                      providerTurnId: null,
                      nativeItemRef: null,
                      parentItemId: null,
                      ordinal: 1,
                      type: "project_action_request",
                      status,
                      title: null,
                      startedAt: NOW,
                      updatedAt: NOW,
                      completedAt: status === "waiting" ? null : NOW,
                    };
                    items.set(command.turnItemId, next);
                    if (command.actionStatus === "pending") {
                      yield* Deferred.succeed(pendingReady, next).pipe(Effect.ignore);
                    }
                    yield* PubSub.publish(eventBus, {
                      type: "turn.item.upserted",
                      threadId: command.threadId,
                    });
                  } else if (command.type === "thread.managed-projects.set") {
                    thread = {
                      ...thread,
                      managedProjectIds: [...command.managedProjectIds],
                    };
                    yield* PubSub.publish(eventBus, {
                      type: "thread.updated",
                      threadId: command.threadId,
                    });
                  } else if (command.type === "thread.metadata.update") {
                    thread = {
                      ...thread,
                      title: command.title ?? thread.title,
                    };
                    yield* PubSub.publish(eventBus, {
                      type: "thread.updated",
                      threadId: command.threadId,
                    });
                  }
                  return { sequence: dispatched.length } as never;
                }),
            }),
            Layer.mock(ThreadLaunch.ThreadLaunchService)({
              checkWorktreeBase: () => Effect.void,
              launch: (input) =>
                Effect.sync(() => {
                  launched.push(input);
                  const createdThreadId = input.threadId ?? ThreadId.make("thread:super-new");
                  return {
                    threadId: createdThreadId,
                    projection: {
                      thread: {
                        id: createdThreadId,
                        projectId: input.projectId,
                        managedProjectIds: [...(input.managedProjectIds ?? [])],
                        title: input.title ?? "Super Project",
                      },
                    },
                  } as never;
                }),
            }),
          ),
        ),
      );

      const service = yield* ProjectActionRequests.ProjectActionRequests.pipe(
        Effect.provide(layer),
      );

      return yield* body({
        service,
        fs,
        tempRoot,
        projectsMap,
        launched,
        dispatched,
        waitForPendingItem: Deferred.await(pendingReady),
        setRunStatus: (next) => {
          runStatus = next;
        },
        getThread: () => thread,
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

it.effect(
  "creates a managed subproject and attaches it to the active Super Project on approval",
  () =>
    withHarness(
      ({ service, waitForPendingItem, getThread }) =>
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(
            service.requestCreate(scope, {
              title: "payments-api",
              attachToThread: true,
              reason: "Add payments service under this Super Project.",
            }),
          );

          const pending = yield* waitForPendingItem;
          expect(pending.actionKind).toBe("create_project");
          expect(pending.proposedAttachToThread).toBe(true);

          yield* service.answer({
            threadId: THREAD_ID,
            turnItemId: pending.id,
            answer: {
              type: "approve_create",
              title: "billing-api",
              workspaceMode: "managed",
              attachToThread: true,
            },
          });

          const result = yield* Fiber.join(fiber);
          expect(result.project.title).toBe("billing-api");
          expect(result.attachedToThread).toBe(true);
          expect(result.managedProjectIds).toContain(result.project.id);
          expect(getThread().managedProjectIds).toContain(result.project.id);
        }),
      { initialManagedProjectIds: [API_PROJECT_ID] },
    ),
);

it.effect("fails requestCreate cleanly when the user declines in the popup", () =>
  withHarness(({ service, waitForPendingItem, projectsMap }) =>
    Effect.gen(function* () {
      const initialCount = projectsMap.size;
      const fiber = yield* Effect.forkChild(
        service.requestCreate(scope, { title: "never-created" }),
      );
      const pending = yield* waitForPendingItem;

      yield* service.answer({
        threadId: THREAD_ID,
        turnItemId: pending.id,
        answer: { type: "decline" },
      });

      const exit = yield* Fiber.await(fiber);
      expect(Exit.isFailure(exit)).toBe(true);
      expect(projectsMap.size).toBe(initialCount);
    }),
  ),
);

it.effect(
  "unregisters a project and detaches it from Super Projects while keeping disk files by default",
  () =>
    withHarness(
      ({ service, fs, waitForPendingItem, projectsMap, getThread }) =>
        Effect.gen(function* () {
          const targetRoot = projectsMap.get(API_PROJECT_ID)!.workspaceRoot;

          const fiber = yield* Effect.forkChild(
            service.requestDelete(scope, { projectId: API_PROJECT_ID }),
          );
          const pending = yield* waitForPendingItem;
          expect(pending.targetIsManagedInThread).toBe(true);

          yield* service.answer({
            threadId: THREAD_ID,
            turnItemId: pending.id,
            answer: { type: "approve_delete", deleteFilesOnDisk: false },
          });

          const result = yield* Fiber.join(fiber);
          expect(result.project.id).toBe(API_PROJECT_ID);
          expect(result.detachedFromThread).toBe(true);
          expect(result.deletedFilesOnDisk).toBe(false);
          expect(projectsMap.has(API_PROJECT_ID)).toBe(false);
          expect(getThread().managedProjectIds).not.toContain(API_PROJECT_ID);
          expect(yield* fs.exists(targetRoot)).toBe(true);
        }),
      { initialManagedProjectIds: [API_PROJECT_ID, WEB_PROJECT_ID] },
    ),
);

it.effect(
  "deletes the project folder on disk when opted in, and refuses protected/primary projects",
  () =>
    withHarness(({ service, fs, waitForPendingItem, projectsMap }) =>
      Effect.gen(function* () {
        const targetRoot = projectsMap.get(WEB_PROJECT_ID)!.workspaceRoot;

        const primaryAttempt = yield* service
          .requestDelete(scope, { projectId: PRIMARY_PROJECT_ID })
          .pipe(Effect.exit);
        expect(Exit.isFailure(primaryAttempt)).toBe(true);

        const scratchAttempt = yield* service
          .requestDelete(scope, { projectId: SCRATCH_PROJECT_ID })
          .pipe(Effect.exit);
        expect(Exit.isFailure(scratchAttempt)).toBe(true);

        const fiber = yield* Effect.forkChild(
          service.requestDelete(scope, { projectId: WEB_PROJECT_ID }),
        );
        const pending = yield* waitForPendingItem;

        yield* service.answer({
          threadId: THREAD_ID,
          turnItemId: pending.id,
          answer: { type: "approve_delete", deleteFilesOnDisk: true },
        });

        const result = yield* Fiber.join(fiber);
        expect(result.deletedFilesOnDisk).toBe(true);
        expect(yield* fs.exists(targetRoot)).toBe(false);
      }),
    ),
);

it.effect(
  "reorganizes projects into a new Super Project even if the user switches mode in the popup",
  () =>
    withHarness(({ service, waitForPendingItem, launched }) =>
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          service.requestOrganizeSuperProject(scope, {
            mode: "current_thread",
            title: "Platform",
            addProjectIds: [API_PROJECT_ID, WEB_PROJECT_ID],
          }),
        );
        const pending = yield* waitForPendingItem;
        expect(pending.organizeMode).toBe("current_thread");

        yield* service.answer({
          threadId: THREAD_ID,
          turnItemId: pending.id,
          answer: {
            type: "approve_organize",
            mode: "new_thread",
            title: "Platform Super Project",
            primaryProjectId: PRIMARY_PROJECT_ID,
            managedProjectIds: [API_PROJECT_ID, WEB_PROJECT_ID],
          },
        });

        const result = yield* Fiber.join(fiber);
        expect(result.status).toBe("completed");
        expect(result.mode).toBe("new_thread");
        expect(result.title).toBe("Platform Super Project");
        expect(result.primaryProjectId).toBe(PRIMARY_PROJECT_ID);
        expect(result.managedProjectIds).toEqual([API_PROJECT_ID, WEB_PROJECT_ID]);
        expect(result.threadId).toBeDefined();
        expect(result.link).toContain("Platform Super Project");
        expect(launched).toHaveLength(1);
        expect(launched[0]?.managedProjectIds).toEqual([API_PROJECT_ID, WEB_PROJECT_ID]);
      }),
    ),
);

it.effect("refuses Super Project organization from subagent threads", () =>
  withHarness(
    ({ service }) =>
      Effect.gen(function* () {
        const exit = yield* service
          .requestOrganizeSuperProject(scope, {
            mode: "new_thread",
            title: "Child Created Super Project",
            primaryProjectId: PRIMARY_PROJECT_ID,
            managedProjectIds: [API_PROJECT_ID],
          })
          .pipe(Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
      }),
    { subagent: true },
  ),
);

it.effect("rejects duplicate answers once a confirmation popup is settled", () =>
  withHarness(({ service, waitForPendingItem }) =>
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        service.requestOrganizeSuperProject(scope, {
          mode: "current_thread",
          title: "Platform",
          addProjectIds: [API_PROJECT_ID],
        }),
      );
      const pending = yield* waitForPendingItem;

      yield* service.answer({
        threadId: THREAD_ID,
        turnItemId: pending.id,
        answer: { type: "decline" },
      });
      const duplicate = yield* service
        .answer({
          threadId: THREAD_ID,
          turnItemId: pending.id,
          answer: { type: "decline" },
        })
        .pipe(Effect.exit);
      expect(Exit.isFailure(duplicate)).toBe(true);

      const result = yield* Fiber.join(fiber);
      expect(result.status).toBe("declined");
    }),
  ),
);
