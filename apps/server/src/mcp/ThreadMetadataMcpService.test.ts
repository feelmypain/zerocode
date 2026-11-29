import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadShell,
} from "@zerocode/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { OrchestratorDispatchError } from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as ThreadMetadataMcpService from "./ThreadMetadataMcpService.ts";

const now = DateTime.makeUnsafe("2026-04-20T12:00:00.000Z");
const primaryProjectId = ProjectId.make("project:primary");
const managedA = ProjectId.make("project:managed-a");
const managedB = ProjectId.make("project:managed-b");
const threadId = ThreadId.make("thread:meta-1");

const baseThread = (
  overrides: {
    readonly title?: string;
    readonly managedProjectIds?: ReadonlyArray<ProjectId>;
  } = {},
): OrchestrationV2AppThread => ({
  id: threadId,
  projectId: primaryProjectId,
  managedProjectIds: overrides.managedProjectIds ?? [],
  title: overrides.title ?? "Initial title",
  providerInstanceId: ProviderInstanceId.make("codex"),
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  linkedPullRequest: null,
  activeProviderThreadId: null,
  lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
  forkedFrom: null,
  createdBy: "user",
  creationSource: "web",
  createdAt: now,
  updatedAt: now,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  archivedAt: null,
  deletedAt: null,
});

const baseShell = (
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell =>
  ({
    ...baseThread(),
    status: "idle",
    latestRunId: null,
    activeRunId: null,
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    visibleItemCount: 0,
    ...overrides,
  }) as unknown as OrchestrationV2ThreadShell;

const clientScope: McpInvocationScope = {
  environmentId: EnvironmentId.make("environment:test"),
  requestNamespace: "client:meta-test",
  thread: undefined,
  client: { sessionId: "session-1", label: "CLI", access: "full-access" },
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

describe("ThreadMetadataMcpService", () => {
  it.effect("dispatches thread.managed-projects.set and returns updated managedProjectIds", () =>
    Effect.gen(function* () {
      const dispatched: Array<OrchestrationV2ServerCommand> = [];
      let currentManaged: ReadonlyArray<ProjectId> = [];
      const layer = ThreadMetadataMcpService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            NodeCrypto.layer,
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: (id) =>
                Effect.succeed(
                  id === threadId ? baseShell({ managedProjectIds: [...currentManaged] }) : null,
                ),
              dispatch: (command) => {
                dispatched.push(command);
                if (command.type === "thread.managed-projects.set") {
                  currentManaged = [...command.managedProjectIds];
                  return Effect.succeed({
                    sequence: 7,
                    storedEvents: [
                      {
                        sequence: 7,
                        commandId: command.commandId,
                        event: {
                          id: EventId.make("evt-7"),
                          type: "thread.managed-projects-updated",
                          threadId,
                          actor: "user",
                          commandId: command.commandId,
                          occurredAt: now,
                          payload: baseThread({ managedProjectIds: [...currentManaged] }),
                        },
                      },
                    ],
                  });
                }
                return Effect.die(`unexpected command ${command.type}`);
              },
            }),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const service = yield* ThreadMetadataMcpService.ThreadMetadataMcpService;
        const setResult = yield* service.update(clientScope, {
          threadId,
          action: "set_managed_projects",
          managedProjectIds: [managedA, managedB],
          clientRequestId: "set-req-1",
        });

        assert.equal(setResult.action, "set_managed_projects");
        assert.equal(setResult.sequence, 7);
        assert.deepStrictEqual(setResult.managedProjectIds, [managedA, managedB]);
        assert.equal(dispatched[0]?.type, "thread.managed-projects.set");
        assert.equal(
          dispatched[0]?.commandId,
          CommandId.make(
            "command:mcp:client%3Ameta-test:thread-update:thread%3Ameta-1:set_managed_projects:set-req-1",
          ),
        );

        const clearResult = yield* service.update(clientScope, {
          threadId,
          action: "set_managed_projects",
          managedProjectIds: [],
          clientRequestId: "clear-req-1",
        });
        assert.deepStrictEqual(clearResult.managedProjectIds, []);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "falls back to thread shell on no-op set_managed_projects and includes managedProjectIds on rename",
    () =>
      Effect.gen(function* () {
        const layer = ThreadMetadataMcpService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              NodeCrypto.layer,
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadShell: (id) =>
                  Effect.succeed(
                    id === threadId
                      ? baseShell({ title: "Kept", managedProjectIds: [managedA] })
                      : null,
                  ),
                dispatch: (command) => {
                  if (command.type === "thread.managed-projects.set") {
                    return Effect.succeed({ sequence: 8, storedEvents: [] });
                  }
                  if (command.type === "thread.metadata.update") {
                    return Effect.succeed({
                      sequence: 9,
                      storedEvents: [
                        {
                          sequence: 9,
                          commandId: command.commandId,
                          event: {
                            id: EventId.make("evt-9"),
                            type: "thread.metadata-updated",
                            threadId,
                            actor: "user",
                            commandId: command.commandId,
                            occurredAt: now,
                            payload: baseThread({
                              title: command.title ?? "Kept",
                              managedProjectIds: [managedA],
                            }),
                          },
                        },
                      ],
                    });
                  }
                  return Effect.die(`unexpected command ${command.type}`);
                },
              }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const service = yield* ThreadMetadataMcpService.ThreadMetadataMcpService;
          const noopResult = yield* service.update(clientScope, {
            threadId,
            action: "set_managed_projects",
            managedProjectIds: [managedA],
          });
          assert.deepStrictEqual(noopResult.managedProjectIds, [managedA]);

          const renameResult = yield* service.update(clientScope, {
            threadId,
            action: "rename",
            title: "Renamed",
          });
          assert.equal(renameResult.title, "Renamed");
          assert.deepStrictEqual(renameResult.managedProjectIds, [managedA]);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("surfaces user-facing dispatch errors when set_managed_projects is rejected", () =>
    Effect.gen(function* () {
      const layer = ThreadMetadataMcpService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            NodeCrypto.layer,
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: () => Effect.succeed(baseShell()),
              dispatch: (command) =>
                Effect.fail(
                  new OrchestratorDispatchError({
                    commandId: command.commandId,
                    commandType: command.type,
                    cause: "Managed project project:missing was not found.",
                  }),
                ),
            }),
          ),
        ),
      );

      const error = yield* Effect.gen(function* () {
        const service = yield* ThreadMetadataMcpService.ThreadMetadataMcpService;
        return yield* service
          .update(clientScope, {
            threadId,
            action: "set_managed_projects",
            managedProjectIds: [ProjectId.make("project:missing")],
          })
          .pipe(Effect.flip);
      }).pipe(Effect.provide(layer));

      assert.equal(error.code, "orchestration_error");
      assert.include(error.message, "Managed project project:missing was not found.");
    }),
  );
});
