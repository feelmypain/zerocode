import {
  NodeId,
  ProjectActionRequestError,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ProjectedTurnItem,
} from "@zerocode/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  buildCreateProjectActionAnswer,
  buildOrganizeSuperProjectAnswer,
  canConfirmCreateProjectAction,
  canConfirmOrganizeSuperProject,
  initialCreateProjectActionForm,
  initialOrganizeSuperProjectForm,
  makeOrganizeSuperProjectPrimary,
  pendingProjectActionRequestsForThread,
  projectActionRequestDisplay,
  projectActionRequestFailureMessage,
  projectActionRequestHeadline,
  switchOrganizeSuperProjectMode,
  toggleOrganizeSuperProject,
  visibleOrganizeSuperProjectForm,
  type ProjectActionRequestItem,
} from "./projectActionRequest.ts";

const NOW = DateTime.makeUnsafe("2026-06-01T12:00:00.000Z");
const THREAD_ID = ThreadId.make("thread-1");
const RUN_LIVE = RunId.make("run-live");
const RUN_DONE = RunId.make("run-done");
const NODE_ID = NodeId.make("node-1");

function makeItem(overrides: Partial<ProjectActionRequestItem> = {}): ProjectActionRequestItem {
  return {
    id: TurnItemId.make("turn-item:project-action:1"),
    threadId: THREAD_ID,
    runId: RUN_LIVE,
    nodeId: NODE_ID,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    type: "project_action_request",
    status: "waiting",
    title: null,
    actionKind: "create_project",
    actionStatus: "pending",
    proposedTitle: "mobile-api",
    proposedAttachToThread: true,
    startedAt: NOW,
    updatedAt: NOW,
    completedAt: null,
    ...overrides,
  };
}

function projected(
  item: ProjectActionRequestItem,
  visibility: OrchestrationV2ProjectedTurnItem["visibility"] = "local",
): OrchestrationV2ProjectedTurnItem {
  return {
    position: 0,
    sourceItemId: item.id,
    item,
    visibility,
    sourceThreadId: THREAD_ID,
  };
}

describe("projectActionRequest helpers", () => {
  it("filters only local pending project action requests belonging to live runs", () => {
    const livePending = makeItem({ id: TurnItemId.make("item-live-pending") });
    const answered = makeItem({
      id: TurnItemId.make("item-answered"),
      actionStatus: "approved",
      status: "completed",
    });
    const completedRun = makeItem({
      id: TurnItemId.make("item-done-run"),
      runId: RUN_DONE,
    });
    const foreignVisibility = makeItem({ id: TurnItemId.make("item-foreign") });

    const pending = pendingProjectActionRequestsForThread({
      turnItems: [
        projected(livePending, "local"),
        projected(answered, "local"),
        projected(completedRun, "local"),
        projected(foreignVisibility, "inherited"),
      ],
      runs: [
        { id: RUN_LIVE, status: "running" },
        { id: RUN_DONE, status: "completed" },
      ],
    });

    expect(pending.map((item) => item.id)).toEqual([livePending.id]);
  });

  it("formats headlines across create, delete, and organize actions", () => {
    expect(
      projectActionRequestHeadline(
        makeItem({
          actionKind: "create_project",
          proposedTitle: "billing",
          proposedAttachToThread: true,
        }),
      ),
    ).toBe("Create subproject billing");

    expect(
      projectActionRequestHeadline(
        makeItem({
          actionKind: "create_project",
          proposedTitle: "billing",
          proposedAttachToThread: false,
        }),
      ),
    ).toBe("Create project billing");

    expect(
      projectActionRequestHeadline(
        makeItem({
          actionKind: "delete_project",
          targetProjectId: ProjectId.make("proj-old"),
          targetProjectTitle: "legacy-app",
        }),
      ),
    ).toBe("Delete project legacy-app");

    expect(
      projectActionRequestHeadline(
        makeItem({
          actionKind: "organize_super_project",
          organizeMode: "new_thread",
          proposedTitle: "Platform",
        }),
      ),
    ).toBe("Create Super Project Platform");

    expect(
      projectActionRequestHeadline(
        makeItem({
          actionKind: "organize_super_project",
          organizeMode: "current_thread",
          proposedTitle: "Platform",
        }),
      ),
    ).toBe("Update Super Project Platform");
  });

  it("computes display state for pending, declined, cancelled, and approved items", () => {
    expect(projectActionRequestDisplay(makeItem(), "local")).toEqual({ kind: "pending" });
    expect(projectActionRequestDisplay(makeItem(), "inherited")).toEqual({
      kind: "pending-elsewhere",
      label: "Waiting for confirmation in source thread",
    });
    expect(projectActionRequestDisplay(makeItem({ actionStatus: "declined" }), "local")).toEqual({
      kind: "answered",
      outcome: "declined",
      label: "Cancelled",
    });
    expect(projectActionRequestDisplay(makeItem({ actionStatus: "cancelled" }), "local")).toEqual({
      kind: "answered",
      outcome: "cancelled",
      label: "Closed",
    });
    expect(
      projectActionRequestDisplay(
        makeItem({
          actionKind: "create_project",
          actionStatus: "approved",
          resultAttachedToThread: true,
        }),
        "local",
      ),
    ).toEqual({
      kind: "answered",
      outcome: "approved",
      label: "Created & added to Super Project",
    });
    expect(
      projectActionRequestDisplay(
        makeItem({
          actionKind: "delete_project",
          actionStatus: "approved",
          resultDeletedFilesOnDisk: false,
        }),
        "local",
      ),
    ).toEqual({
      kind: "answered",
      outcome: "approved",
      label: "Deleted (files kept)",
    });
    expect(
      projectActionRequestDisplay(
        makeItem({
          actionKind: "delete_project",
          actionStatus: "approved",
          resultDeletedFilesOnDisk: true,
        }),
        "local",
      ),
    ).toEqual({
      kind: "answered",
      outcome: "approved",
      label: "Deleted (files removed)",
    });
    expect(
      projectActionRequestDisplay(
        makeItem({
          actionKind: "organize_super_project",
          organizeMode: "new_thread",
          actionStatus: "approved",
          resultManagedProjectIds: [ProjectId.make("p-2"), ProjectId.make("p-3")],
        }),
        "local",
      ),
    ).toEqual({
      kind: "answered",
      outcome: "approved",
      label: "Created (3 projects)",
    });
  });

  it("formats user-facing failure messages and hides opaque defects", () => {
    const known = new ProjectActionRequestError({ reason: "workspace_conflict" });
    expect(projectActionRequestFailureMessage(known)).toBe(
      "That folder is already registered to another project.",
    );
    expect(projectActionRequestFailureMessage(new Error("SQLITE_BUSY"))).toBe(
      "Could not complete the project action. Try again.",
    );
  });

  it("validates and builds create project form answers", () => {
    const item = makeItem({
      actionKind: "create_project",
      proposedTitle: "  billing-api  ",
      proposedAttachToThread: true,
    });
    const managedForm = initialCreateProjectActionForm(item, false);
    expect(managedForm.workspaceMode).toBe("managed");
    expect(managedForm.attachToThread).toBe(true);
    expect(canConfirmCreateProjectAction(managedForm)).toBe(true);
    expect(buildCreateProjectActionAnswer(managedForm, false)).toEqual({
      type: "approve_create",
      title: "billing-api",
      workspaceMode: "managed",
      attachToThread: true,
    });

    const subagentForm = initialCreateProjectActionForm(item, true);
    expect(subagentForm.attachToThread).toBe(false);

    const customBlank = { ...managedForm, workspaceMode: "custom" as const, workspaceRoot: "   " };
    expect(canConfirmCreateProjectAction(customBlank)).toBe(false);

    const customValid = { ...customBlank, workspaceRoot: " /repos/billing " };
    expect(canConfirmCreateProjectAction(customValid)).toBe(true);
    expect(buildCreateProjectActionAnswer(customValid, false)).toEqual({
      type: "approve_create",
      title: "billing-api",
      workspaceMode: "custom",
      workspaceRoot: "/repos/billing",
      createWorkspaceRootIfMissing: true,
      attachToThread: true,
    });
  });

  it("keeps the scratch workspace out of both modes of a Super Project approval", () => {
    const scratch = ProjectId.make("scratch");
    const selected = ProjectId.make("selected");
    const item = makeItem({
      actionKind: "organize_super_project",
      organizeMode: "current_thread",
      proposedPrimaryProjectId: scratch,
      proposedManagedProjectIds: [selected],
      proposedTitle: "Coordination",
    });
    const current = visibleOrganizeSuperProjectForm(
      initialOrganizeSuperProjectForm(item, false),
      scratch,
    );
    expect(current.primaryProjectId).toBeUndefined();
    expect(canConfirmOrganizeSuperProject(current)).toBe(true);
    expect(
      projectActionRequestDisplay(
        { ...item, actionStatus: "approved", resultManagedProjectIds: [selected] },
        "local",
        undefined,
        scratch,
      ),
    ).toMatchObject({ label: "Updated (1 project)" });
    expect(buildOrganizeSuperProjectAnswer(current)).toEqual({
      type: "approve_organize",
      mode: "current_thread",
      title: "Coordination",
      managedProjectIds: [selected],
    });
    const next = visibleOrganizeSuperProjectForm(
      switchOrganizeSuperProjectMode(current, "new_thread", scratch, scratch),
      scratch,
    );
    expect(next.primaryProjectId).toBe(selected);
    expect(next.managedProjectIds).toEqual([]);
    expect(
      visibleOrganizeSuperProjectForm(
        switchOrganizeSuperProjectMode(next, "current_thread", scratch, scratch),
        scratch,
      ),
    ).toEqual(current);
  });

  it("manages organize Super Project primary swaps and mode switches", () => {
    const p1 = ProjectId.make("p-1");
    const p2 = ProjectId.make("p-2");
    const p3 = ProjectId.make("p-3");
    const item = makeItem({
      actionKind: "organize_super_project",
      organizeMode: "new_thread",
      proposedTitle: "Core Platform",
      proposedPrimaryProjectId: p1,
      proposedManagedProjectIds: [p2],
    });

    let form = initialOrganizeSuperProjectForm(item, false);
    expect(canConfirmOrganizeSuperProject(form)).toBe(true);

    form = toggleOrganizeSuperProject(form, p3);
    expect(form.managedProjectIds).toEqual([p2, p3]);

    form = makeOrganizeSuperProjectPrimary(form, p2);
    expect(form.primaryProjectId).toBe(p2);
    expect(form.managedProjectIds).toEqual([p1, p3]);
    expect(buildOrganizeSuperProjectAnswer(form)).toEqual({
      type: "approve_organize",
      mode: "new_thread",
      title: "Core Platform",
      primaryProjectId: p2,
      managedProjectIds: [p1, p3],
    });

    const backToCurrent = switchOrganizeSuperProjectMode(form, "current_thread", p1, p1);
    expect(backToCurrent.mode).toBe("current_thread");
    expect(backToCurrent.primaryProjectId).toBe(p1);
    expect(backToCurrent.managedProjectIds).toEqual([p2, p3]);
    expect(buildOrganizeSuperProjectAnswer(backToCurrent)).toEqual({
      type: "approve_organize",
      mode: "current_thread",
      title: "Core Platform",
      managedProjectIds: [p2, p3],
    });
  });
});
