import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
  type ModelSelection,
} from "@zerocode/contracts";
import * as McpProviderSessions from "@zerocode/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@zerocode/provider-core/server/ProviderAdapter";
import type { ProviderInstance } from "@zerocode/provider-core/server/driver";
import { reduceOrchestrationV2ThreadProjection } from "@zerocode/shared/orchestrationV2ProjectionReducer";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { createAttachmentId } from "../attachmentStore.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { layerNoTaskFolders } from "./ProviderTurnStartService.testkit.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import * as ThreadSearch from "./ThreadSearch.ts";

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;

const driver = ProviderDriverKind.make("codex");
const orchestrationAdapter = {
  instanceId: modelSelection.instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("sessions are not used by history clear tests"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const providerInstance = {
  instanceId: modelSelection.instanceId,
  driverKind: driver,
  continuationIdentity: {
    driverKind: driver,
    continuationKey: "codex:history-clear-test",
  },
  displayName: "Codex test",
  enabled: true,
  snapshot: { getSnapshot: Effect.succeed({}) } as unknown as ProviderInstance["snapshot"],
  orchestrationAdapter,
  textGeneration: {} as ProviderInstance["textGeneration"],
} satisfies ProviderInstance;

const layerPlatformTest = Layer.mergeAll(
  Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
    runForThread: () => Effect.succeed({ status: "no-script" }),
  }),
  Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
  Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
    resolveLink: () => Effect.die("unused title link"),
  }),
);

const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "zerocode-thread-history-clear-",
});

const layerVcsDriverRegistryTest = VcsDriverRegistry.layer.pipe(
  Layer.provide(VcsProcess.layer),
  Layer.provide(layerServerConfig),
  Layer.provide(layerPlatformTest),
);

const layerCheckpointStoreTest = CheckpointStore.layer.pipe(
  Layer.provide(layerVcsDriverRegistryTest),
);

const layerGitWorkflowTest = Layer.merge(
  Layer.mock(GitWorkflow.GitWorkflowService)({
    pruneWorktrees: () => Effect.void,
    createWorktree: () => Effect.succeed({} as never),
  }),
  layerNoTaskFolders,
);

const layerProjectServiceTest = Layer.mock(ProjectService.ProjectService)({
  getById: () => Effect.succeedNone,
});

const layerTestProviderInstanceRegistry = Layer.merge(
  ModelManifest.layerTest,
  Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
    getInstance: (instanceId) =>
      Effect.succeed(instanceId === providerInstance.instanceId ? providerInstance : undefined),
    listInstances: Effect.succeed([providerInstance]),
    listUnavailable: Effect.succeed([]),
    streamChanges: Stream.empty,
    subscribeChanges: Effect.never,
  }),
);

const layerTest = Layer.mergeAll(
  RuntimeLayer.layer,
  RuntimeLayer.layerEventSink,
  ProjectStore.layer,
  ProjectionStore.layer,
  EffectOutbox.layer,
  ThreadSearch.layer,
).pipe(
  Layer.provide(McpSessionRegistryTestkit.layer),
  Layer.provide(McpProviderSessions.layer),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(layerCheckpointStoreTest),
  Layer.provide(layerServerConfig),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(layerTestProviderInstanceRegistry),
  Layer.provide(layerGitWorkflowTest),
  Layer.provide(layerProjectServiceTest),
  Layer.provide(layerPlatformTest),
);

const createProject = (projectId: ProjectId, title: string) =>
  Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
    projects.apply({
      sequence: 0,
      eventId: EventId.make(`created:${projectId}`),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: "2026-09-01T00:00:00.000Z",
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title,
        workspaceRoot: `/work/${projectId}`,
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-09-01T00:00:00.000Z",
        updatedAt: "2026-09-01T00:00:00.000Z",
      },
    }),
  );

it.effect(
  "clears messages, runs, search hits, and provider sessions while preserving thread metadata and subprojects",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const search = yield* ThreadSearch.ThreadSearch;

      const primaryProjectId = ProjectId.make("project:primary");
      const subProjectId = ProjectId.make("project:sub");
      yield* createProject(primaryProjectId, "Majin");
      yield* createProject(subProjectId, "Bastion");

      const threadId = ThreadId.make("thread:reset-in-place");
      const now = DateTime.makeUnsafe("2026-09-02T00:00:00.000Z");

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd:create"),
        threadId,
        projectId: primaryProjectId,
        managedProjectIds: [subProjectId],
        title: "Super Project Thread",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: "feature/reset",
        worktreePath: "/work/project:primary-wt",
        createdBy: "user",
        creationSource: "web",
      });

      const sessionId = ProviderSessionId.make("session:live");
      const providerThreadId = ProviderThreadId.make("provider-thread:live");
      const runId = RunId.make("run:completed-1");
      const rootNodeId = NodeId.make("node:root-1");
      const userMessageId = MessageId.make("msg:user-1");
      const assistantMessageId = MessageId.make("msg:assistant-1");
      const attachmentId = createAttachmentId(threadId);
      if (attachmentId === null) throw new Error("expected attachmentId");

      yield* eventSink.write({
        events: [
          {
            id: EventId.make("ev:session-attached"),
            type: "provider-session.attached",
            threadId,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: {
              id: sessionId,
              driver,
              providerInstanceId: modelSelection.instanceId,
              status: "running",
              cwd: "/work/project:primary-wt",
              model: modelSelection.model,
              capabilities: CodexProviderCapabilitiesV2,
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
          },
          {
            id: EventId.make("ev:provider-thread"),
            type: "provider-thread.updated",
            threadId,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: {
              id: providerThreadId,
              driver,
              providerInstanceId: modelSelection.instanceId,
              providerSessionId: sessionId,
              appThreadId: threadId,
              ownerNodeId: null,
              nativeThreadRef: null,
              nativeConversationHeadRef: null,
              status: "active",
              firstRunOrdinal: 1,
              lastRunOrdinal: 1,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            },
          },
          {
            id: EventId.make("ev:run-completed"),
            type: "run.created",
            threadId,
            runId,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: {
              id: runId,
              threadId,
              ordinal: 1,
              providerInstanceId: modelSelection.instanceId,
              modelSelection,
              providerThreadId,
              userMessageId,
              rootNodeId,
              activeAttemptId: null,
              status: "completed",
              queuePosition: null,
              requestedAt: now,
              startedAt: now,
              completedAt: now,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
          {
            id: EventId.make("ev:user-msg"),
            type: "message.updated",
            threadId,
            runId,
            occurredAt: now,
            payload: {
              id: userMessageId,
              threadId,
              runId,
              nodeId: rootNodeId,
              createdBy: "user",
              creationSource: "web",
              role: "user",
              text: "Unique needlephrase before reset",
              attachments: [
                {
                  type: "image",
                  id: attachmentId,
                  name: "shot.png",
                  mimeType: "image/png",
                  sizeBytes: 128,
                },
              ],
              streaming: false,
              createdAt: now,
              updatedAt: now,
            },
          },
          {
            id: EventId.make("ev:assistant-msg"),
            type: "message.updated",
            threadId,
            runId,
            occurredAt: now,
            payload: {
              id: assistantMessageId,
              threadId,
              runId,
              nodeId: rootNodeId,
              createdBy: "agent",
              creationSource: "provider",
              role: "assistant",
              text: "Assistant reply referencing needlephrase",
              attachments: [],
              streaming: false,
              createdAt: now,
              updatedAt: now,
            },
          },
          {
            id: EventId.make("ev:turn-item"),
            type: "turn-item.updated",
            threadId,
            runId,
            occurredAt: now,
            payload: {
              id: TurnItemId.make("item:assistant-1"),
              threadId,
              runId,
              nodeId: rootNodeId,
              providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              type: "assistant_message",
              status: "completed",
              title: null,
              messageId: assistantMessageId,
              text: "Assistant reply referencing needlephrase",
              streaming: false,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          },
        ],
      });

      const beforeProjection = yield* orchestrator.getThreadProjection(threadId);
      assert.lengthOf(beforeProjection.messages, 2);
      assert.lengthOf(beforeProjection.runs, 1);
      assert.lengthOf(beforeProjection.turnItems, 1);

      const hitsBefore = yield* search.searchThreads({ query: "needlephrase" });
      assert.lengthOf(hitsBefore.matches, 1);

      const beforeSequence = (yield* orchestrator.getThreadSnapshot(threadId)).snapshotSequence;

      yield* orchestrator.dispatch({
        type: "thread.history.clear",
        commandId: CommandId.make("cmd:clear-history"),
        threadId,
      });

      const emitted = yield* Stream.runCollect(
        orchestrator
          .streamStoredEventsFrom({ threadId, afterSequence: beforeSequence })
          .pipe(Stream.take(2)),
      );
      const emittedEvents = emitted.map((stored) => stored.event);

      const clearedEvent = emittedEvents.find((event) => event.type === "thread.history-cleared");
      assert.isDefined(clearedEvent);
      assert.isTrue(emittedEvents.some((event) => event.type === "provider-session.detached"));

      const afterProjection = yield* orchestrator.getThreadProjection(threadId);
      assert.lengthOf(afterProjection.messages, 0);
      assert.lengthOf(afterProjection.runs, 0);
      assert.lengthOf(afterProjection.turnItems, 0);
      assert.lengthOf(afterProjection.providerSessions, 0);
      assert.lengthOf(afterProjection.providerThreads, 0);
      assert.equal(afterProjection.thread.title, "Super Project Thread");
      assert.equal(afterProjection.thread.projectId, primaryProjectId);
      assert.deepEqual(afterProjection.thread.managedProjectIds, [subProjectId]);
      assert.equal(afterProjection.thread.branch, "feature/reset");
      assert.equal(afterProjection.thread.worktreePath, "/work/project:primary-wt");
      assert.isNull(afterProjection.thread.activeProviderThreadId);

      // Client reducer matches the server projection when applying emitted events.
      const reduced = emittedEvents.reduce(
        (acc, event) =>
          reduceOrchestrationV2ThreadProjection(acc, event, {
            applyThreadPullRequestLinkUpdate: (t) => t,
          }).projection,
        beforeProjection,
      );
      assert.lengthOf(reduced.messages, 0);
      assert.lengthOf(reduced.runs, 0);
      assert.lengthOf(reduced.turnItems, 0);
      assert.equal(reduced.thread.title, "Super Project Thread");
      assert.deepEqual(reduced.thread.managedProjectIds, [subProjectId]);

      // FTS5 search index no longer surfaces cleared messages.
      const hitsAfter = yield* search.searchThreads({ query: "needlephrase" });
      assert.lengthOf(hitsAfter.matches, 0);

      // Detach + attachment cleanup effects are enqueued.
      const pendingEffects = yield* outbox.listByCommandId(CommandId.make("cmd:clear-history"));
      assert.isTrue(
        pendingEffects.some(
          (effect) =>
            effect.request.type === "provider-session.detach" &&
            effect.request.providerSessionId === sessionId &&
            effect.request.revokeMcpCredential === true,
        ),
      );
      assert.isTrue(
        pendingEffects.some(
          (effect) =>
            effect.request.type === "attachment.cleanup" &&
            effect.request.attachmentIds.includes(attachmentId),
        ),
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect("rejects resetting history while a run is active or after archiving", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;

    const projectId = ProjectId.make("project:busy");
    yield* createProject(projectId, "Busy Project");

    const threadId = ThreadId.make("thread:busy-reset");
    const now = DateTime.makeUnsafe("2026-09-02T00:00:00.000Z");

    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("cmd:create-busy"),
      threadId,
      projectId,
      title: "Busy Thread",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });

    const runId = RunId.make("run:running-1");
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("ev:running-run"),
          type: "run.created",
          threadId,
          runId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: {
            id: runId,
            threadId,
            ordinal: 1,
            providerInstanceId: modelSelection.instanceId,
            modelSelection,
            providerThreadId: null,
            userMessageId: MessageId.make("msg:running-user"),
            rootNodeId: NodeId.make("node:running-root"),
            activeAttemptId: null,
            status: "running",
            queuePosition: null,
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ],
    });

    const busyError = yield* Effect.flip(
      orchestrator.dispatch({
        type: "thread.history.clear",
        commandId: CommandId.make("cmd:clear-while-running"),
        threadId,
      }),
    );
    assert.equal(busyError._tag, "OrchestratorCommandRejectedError");
    if (busyError._tag === "OrchestratorCommandRejectedError") {
      assert.include(
        String(busyError.cause),
        "Stop the running turn before resetting this thread.",
      );
    }

    // Mark the run completed, then archive and verify reset is also rejected on archived threads.
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("ev:complete-run"),
          type: "run.updated",
          threadId,
          runId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: {
            id: runId,
            threadId,
            ordinal: 1,
            providerInstanceId: modelSelection.instanceId,
            modelSelection,
            providerThreadId: null,
            userMessageId: MessageId.make("msg:running-user"),
            rootNodeId: NodeId.make("node:running-root"),
            activeAttemptId: null,
            status: "completed",
            queuePosition: null,
            requestedAt: now,
            startedAt: now,
            completedAt: now,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ],
    });
    yield* orchestrator.dispatch({
      type: "thread.archive",
      commandId: CommandId.make("cmd:archive"),
      threadId,
    });
    const archivedError = yield* Effect.flip(
      orchestrator.dispatch({
        type: "thread.history.clear",
        commandId: CommandId.make("cmd:clear-archived"),
        threadId,
      }),
    );
    assert.equal(archivedError._tag, "OrchestratorCommandRejectedError");
  }).pipe(Effect.provide(layerTest)),
);
