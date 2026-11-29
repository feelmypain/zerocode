import "~/index.css";
import { RegistryContext } from "@effect/atom-react";
import { scopeProjectRef, scopedThreadKey } from "@zerocode/client-runtime/environment";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@zerocode/client-runtime/state/shell";
import { EnvironmentId, ProjectId, ThreadId, type ScopedThreadRef } from "@zerocode/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  projects: [] as Array<EnvironmentProject>,
  thread: null as EnvironmentThreadShell | null,
  threadShells: [] as Array<EnvironmentThreadShell>,
  canOperate: true,
  deleteThread:
    vi.fn<(target: ScopedThreadRef) => Promise<AsyncResult.AsyncResult<void, unknown>>>(),
  moveThreadToProject:
    vi.fn<
      (
        target: ScopedThreadRef,
        projectId: ProjectId,
      ) => Promise<AsyncResult.AsyncResult<void, unknown>>
    >(),
  setThreadManagedProjects:
    vi.fn<
      (
        target: ScopedThreadRef,
        managedProjectIds: ReadonlyArray<ProjectId>,
      ) => Promise<AsyncResult.AsyncResult<void, unknown>>
    >(),
  deleteProject:
    vi.fn<
      (payload: {
        environmentId: EnvironmentId;
        input: { projectId: ProjectId; force?: boolean };
      }) => Promise<AsyncResult.AsyncResult<void, unknown>>
    >(),
}));

vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () => state.projects,
  useThreadShell: () => state.thread,
  useQuietThreadShells: () => state.threadShells,
  useServerConfigs: () =>
    new Map([[EnvironmentId.make("env-1"), { scratchWorkspaceRoot: "/scratch" } as never]]),
}));

vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => state.canOperate,
}));

vi.mock(import("~/hooks/useThreadActions"), async (original) => ({
  ...(await original()),
  useThreadActions: (() => ({
    deleteThread: state.deleteThread,
    moveThreadToProject: state.moveThreadToProject,
    setThreadManagedProjects: state.setThreadManagedProjects,
  })) as never,
}));

vi.mock(import("~/state/use-orchestration-command"), async (original) => ({
  ...(await original()),
  useOrchestrationCommand: (() => state.deleteProject) as never,
}));

import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { makeThreadFixture } from "~/test-fixtures";
import { useUiStateStore } from "~/uiStateStore";
import { act, render } from "../../../test/render";
import { toastManager } from "../ui/toast";
import {
  closeSuperProjectDissolveDialog,
  openSuperProjectDissolveDialog,
  type SuperProjectDissolveRequest,
} from "./managedProjectsDialogState";
import { SuperProjectDissolveDialogHost } from "./SuperProjectDissolveDialog";

const ENV_ID = EnvironmentId.make("env-1");
const OTHER_ENV_ID = EnvironmentId.make("env-2");
const PRIMARY_PROJECT_ID = ProjectId.make("proj-primary");
const API_PROJECT_ID = ProjectId.make("proj-api");
const SCRATCH_PROJECT_ID = ProjectId.make("proj-scratch");
const THREAD_ID = ThreadId.make("thread-1");
const THREAD_REF: ScopedThreadRef = { environmentId: ENV_ID, threadId: THREAD_ID };
const THREAD_KEY = scopedThreadKey(THREAD_REF);

function makeProject(
  id: string,
  title: string,
  overrides: Partial<EnvironmentProject> = {},
): EnvironmentProject {
  return {
    id: ProjectId.make(id),
    environmentId: ENV_ID,
    title,
    workspaceRoot: `/workspace/org/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
    ...overrides,
  };
}

function setup(
  input: {
    projects: Array<EnvironmentProject>;
    projectId?: ProjectId;
    managedProjectIds?: ReadonlyArray<ProjectId>;
    threadTitle?: string;
    otherThreads?: Array<EnvironmentThreadShell>;
    keptSuperProjectThreadKeys?: Array<string>;
    subagent?: boolean;
    canOperate?: boolean;
  },
  options: { readonly resetRegistry?: boolean } = {},
) {
  state.projects = input.projects;
  state.canOperate = input.canOperate ?? true;
  const thread = makeThreadFixture({
    environmentId: ENV_ID,
    id: THREAD_ID,
    projectId: input.projectId ?? PRIMARY_PROJECT_ID,
    title: input.threadTitle ?? "Release Coordination",
    managedProjectIds: [...(input.managedProjectIds ?? [])],
    lineage: input.subagent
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
  });
  state.thread = thread;
  state.threadShells = [thread, ...(input.otherThreads ?? [])];
  state.deleteThread.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.moveThreadToProject.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.setThreadManagedProjects.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.deleteProject.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  useUiStateStore.setState({
    keptSuperProjectThreadKeys: input.keptSuperProjectThreadKeys ?? [],
  });
  if (options.resetRegistry !== false) {
    appAtomRegistry.reset();
  }
}

async function openDialog(
  input: Parameters<typeof setup>[0],
  requestOverrides: Partial<SuperProjectDissolveRequest> = {},
) {
  setup(input);
  await using stack = new AsyncDisposableStack();
  stack.defer(() => {
    closeSuperProjectDissolveDialog();
    appAtomRegistry.reset();
    useUiStateStore.setState({ keptSuperProjectThreadKeys: [] });
  });
  const screen = stack.use(
    await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <SuperProjectDissolveDialogHost />
      </RegistryContext.Provider>,
    ),
  );
  const request: SuperProjectDissolveRequest = {
    threadRef: THREAD_REF,
    removedProjectIds: [API_PROJECT_ID],
    remainingProjectId: PRIMARY_PROJECT_ID,
    removingPrimary: false,
    initialStep: "keep-or-delete",
    ...requestOverrides,
  };
  await act(() => openSuperProjectDissolveDialog(request));
  const owned = stack.move();
  return {
    ...screen,
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

it("Step 1 Keep Super Project clears managed projects, marks kept, runs onRemoved, and closes", async () => {
  const primary = makeProject("proj-primary", "Primary App", {
    workspaceRoot: "/work/acme/primary-app",
  });
  const api = makeProject("proj-api", "API Service");
  const onRemoved = vi.fn();
  const toastSpy = vi.spyOn(toastManager, "add");

  try {
    await using _dialog = await openDialog(
      {
        projects: [primary, api],
        managedProjectIds: [api.id],
      },
      {
        removedProjectIds: [api.id],
        remainingProjectId: primary.id,
        removingPrimary: false,
        initialStep: "keep-or-delete",
        onRemoved,
      },
    );

    await expect.element(page.getByText("Only 1 project remains")).toBeVisible();
    await expect
      .element(
        page.getByText(/Removing API Service leaves only Primary App in this Super Project\./),
      )
      .toBeVisible();
    await expect.element(page.getByText("…/acme/primary-app")).toBeVisible();
    await expect.element(page.getByText("Conversation: Release Coordination")).toBeVisible();

    await page.getByTestId("super-project-keep-button").click();

    expect(state.moveThreadToProject).not.toHaveBeenCalled();
    expect(state.setThreadManagedProjects).toHaveBeenCalledExactlyOnceWith(THREAD_REF, []);
    expect(useUiStateStore.getState().keptSuperProjectThreadKeys).toContain(THREAD_KEY);
    expect(onRemoved).toHaveBeenCalledTimes(1);
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "success",
        title: "Kept Super Project with Primary App",
      }),
    );
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  } finally {
    toastSpy.mockRestore();
  }
});

it("Step 1 Keep Super Project moves primary first when removingPrimary is true", async () => {
  const primary = makeProject("proj-primary", "Primary App");
  const api = makeProject("proj-api", "API Service");
  const onRemoved = vi.fn();

  await using _dialog = await openDialog(
    {
      projects: [primary, api],
      projectId: primary.id,
      managedProjectIds: [api.id],
    },
    {
      removedProjectIds: [primary.id],
      remainingProjectId: api.id,
      removingPrimary: true,
      initialStep: "keep-or-delete",
      onRemoved,
    },
  );

  await expect
    .element(page.getByText(/Removing Primary App leaves only API Service in this Super Project\./))
    .toBeVisible();

  await page.getByTestId("super-project-keep-button").click();

  expect(state.moveThreadToProject).toHaveBeenCalledExactlyOnceWith(THREAD_REF, api.id);
  expect(state.setThreadManagedProjects).toHaveBeenCalledExactlyOnceWith(THREAD_REF, []);
  expect(state.moveThreadToProject.mock.invocationCallOrder[0]!).toBeLessThan(
    state.setThreadManagedProjects.mock.invocationCallOrder[0]!,
  );
  expect(useUiStateStore.getState().keptSuperProjectThreadKeys).toContain(THREAD_KEY);
  expect(onRemoved).toHaveBeenCalledTimes(1);
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
});

it("Step 1 -> Step 2 Keep conversation and project dissolves Super Project without deleting thread or project", async () => {
  const primary = makeProject("proj-primary", "Primary App");
  const api = makeProject("proj-api", "API Service");
  const web = makeProject("proj-web", "Web App");
  const onRemoved = vi.fn();

  await using _dialog = await openDialog(
    {
      projects: [primary, api, web],
      managedProjectIds: [api.id, web.id],
      keptSuperProjectThreadKeys: [THREAD_KEY],
    },
    {
      removedProjectIds: [api.id, web.id],
      remainingProjectId: primary.id,
      removingPrimary: false,
      initialStep: "keep-or-delete",
      onRemoved,
    },
  );

  await expect
    .element(
      page.getByText(/Removing those projects leaves only Primary App in this Super Project\./),
    )
    .toBeVisible();

  await page.getByTestId("super-project-delete-step-button").click();

  await expect.element(page.getByRole("heading", { name: "Delete Super Project" })).toBeVisible();
  await expect
    .element(page.getByTestId("super-project-keep-conversation-option"))
    .toHaveAttribute("aria-checked", "true");
  await expect
    .element(page.getByTestId("super-project-confirm-delete-button"))
    .toHaveTextContent("Keep conversation");

  await page.getByTestId("super-project-confirm-delete-button").click();

  expect(state.setThreadManagedProjects).toHaveBeenCalledExactlyOnceWith(THREAD_REF, []);
  expect(state.deleteThread).not.toHaveBeenCalled();
  expect(state.deleteProject).not.toHaveBeenCalled();
  expect(useUiStateStore.getState().keptSuperProjectThreadKeys).not.toContain(THREAD_KEY);
  expect(onRemoved).toHaveBeenCalledTimes(1);
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
});

it("Step 1 -> Step 2 Delete conversation without removing project deletes only the thread", async () => {
  const primary = makeProject("proj-primary", "Primary App");
  const api = makeProject("proj-api", "API Service");
  const onRemoved = vi.fn();

  await using _dialog = await openDialog(
    {
      projects: [primary, api],
      managedProjectIds: [api.id],
      keptSuperProjectThreadKeys: [THREAD_KEY],
    },
    {
      removedProjectIds: [api.id],
      remainingProjectId: primary.id,
      removingPrimary: false,
      initialStep: "keep-or-delete",
      onRemoved,
    },
  );

  await page.getByTestId("super-project-delete-step-button").click();
  await page.getByTestId("super-project-delete-conversation-option").click();

  await expect
    .element(page.getByTestId("super-project-delete-conversation-option"))
    .toHaveAttribute("aria-checked", "true");
  await expect
    .element(page.getByTestId("super-project-also-remove-project-checkbox"))
    .not.toBeChecked();
  await expect
    .element(page.getByTestId("super-project-confirm-delete-button"))
    .toHaveTextContent("Delete Super Project");

  await page.getByTestId("super-project-confirm-delete-button").click();

  expect(state.deleteThread).toHaveBeenCalledExactlyOnceWith(THREAD_REF);
  expect(state.deleteProject).not.toHaveBeenCalled();
  expect(useUiStateStore.getState().keptSuperProjectThreadKeys).not.toContain(THREAD_KEY);
  expect(onRemoved).toHaveBeenCalledTimes(1);
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
});

it("Step 2 Delete conversation with Also remove project shows warning, deletes thread and project, and clears project drafts", async () => {
  const primary = makeProject("proj-primary", "Primary App");
  const api = makeProject("proj-api", "API Service");
  const onRemoved = vi.fn();
  const projectRef = scopeProjectRef(ENV_ID, primary.id);
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(projectRef, DraftId.make("draft-primary"));

  const otherActive1 = makeThreadFixture({
    environmentId: ENV_ID,
    id: ThreadId.make("thread-other-1"),
    projectId: primary.id,
  });
  const otherActive2 = makeThreadFixture({
    environmentId: ENV_ID,
    id: ThreadId.make("thread-other-2"),
    projectId: primary.id,
  });
  const deletedInSameProject = makeThreadFixture({
    environmentId: ENV_ID,
    id: ThreadId.make("thread-deleted"),
    projectId: primary.id,
    deletedAt: "2026-01-03T00:00:00.000Z",
  });
  const otherProjectThread = makeThreadFixture({
    environmentId: ENV_ID,
    id: ThreadId.make("thread-other-project"),
    projectId: api.id,
  });
  const otherEnvThread = makeThreadFixture({
    environmentId: OTHER_ENV_ID,
    id: ThreadId.make("thread-other-env"),
    projectId: primary.id,
  });

  try {
    await using _dialog = await openDialog(
      {
        projects: [primary, api],
        managedProjectIds: [api.id],
        otherThreads: [
          otherActive1,
          otherActive2,
          deletedInSameProject,
          otherProjectThread,
          otherEnvThread,
        ],
      },
      {
        removedProjectIds: [api.id],
        remainingProjectId: primary.id,
        removingPrimary: false,
        initialStep: "delete-disposition",
        onRemoved,
      },
    );

    await page.getByTestId("super-project-delete-conversation-option").click();
    await expect
      .element(page.getByText("Also removes 2 other conversations in this project."))
      .toBeVisible();

    await page.getByTestId("super-project-also-remove-project-checkbox").click();
    await expect
      .element(page.getByTestId("super-project-confirm-delete-button"))
      .toHaveTextContent("Delete conversation & remove project");

    await page.getByTestId("super-project-confirm-delete-button").click();

    expect(state.deleteThread).toHaveBeenCalledExactlyOnceWith(THREAD_REF);
    expect(state.deleteProject).toHaveBeenCalledExactlyOnceWith({
      environmentId: ENV_ID,
      input: {
        projectId: primary.id,
        force: true,
      },
    });
    expect(useComposerDraftStore.getState().getDraftThreadByProjectRef(projectRef)).toBeNull();
    expect(onRemoved).toHaveBeenCalledTimes(1);
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  } finally {
    useComposerDraftStore.getState().clearProjectDraftThreadId(projectRef);
  }
});

it("handles direct Step 2 Cancel, Step 1 Back navigation, command errors, project-removal partial failure, scratch projects, and subagents", async () => {
  const primary = makeProject("proj-primary", "Primary App");
  const api = makeProject("proj-api", "API Service");
  const scratch = makeProject(SCRATCH_PROJECT_ID, "Scratch", {
    workspaceRoot: "/scratch",
    isScratch: true,
  });
  const onRemoved = vi.fn();

  // Direct Step 2 shows Cancel (not Back) and closes without mutating.
  {
    await using _dialog = await openDialog(
      {
        projects: [primary, api],
        managedProjectIds: [],
        keptSuperProjectThreadKeys: [THREAD_KEY],
      },
      {
        removedProjectIds: [],
        remainingProjectId: primary.id,
        removingPrimary: false,
        initialStep: "delete-disposition",
        onRemoved,
      },
    );

    await expect.element(page.getByRole("button", { name: "Cancel" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Back" })).not.toBeInTheDocument();

    state.deleteThread.mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail(new Error("Delete thread rejected"))),
    );
    await page.getByTestId("super-project-delete-conversation-option").click();
    await page.getByTestId("super-project-confirm-delete-button").click();

    await expect.element(page.getByRole("alert")).toHaveTextContent("Delete thread rejected");
    await expect.element(page.getByRole("dialog")).toBeVisible();
    expect(onRemoved).not.toHaveBeenCalled();

    await page.getByRole("button", { name: "Cancel" }).click();
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  }

  // Step 1 -> Step 2 shows Back button returning to Step 1, and Step 1 errors stay visible.
  {
    await using _dialog = await openDialog(
      {
        projects: [primary, api],
        managedProjectIds: [api.id],
      },
      {
        removedProjectIds: [api.id],
        remainingProjectId: primary.id,
        removingPrimary: false,
        initialStep: "keep-or-delete",
        onRemoved,
      },
    );

    await page.getByTestId("super-project-delete-step-button").click();
    await expect.element(page.getByRole("button", { name: "Back" })).toBeVisible();
    await page.getByRole("button", { name: "Back" }).click();
    await expect.element(page.getByText("Only 1 project remains")).toBeVisible();

    state.setThreadManagedProjects.mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail(new Error("Managed update failed"))),
    );
    await page.getByTestId("super-project-keep-button").click();
    await expect.element(page.getByRole("alert")).toHaveTextContent("Managed update failed");
    await expect.element(page.getByRole("dialog")).toBeVisible();
    expect(useUiStateStore.getState().keptSuperProjectThreadKeys).not.toContain(THREAD_KEY);

    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  }

  // Partial failure: thread deleted, project delete fails -> still calls onRemoved, toasts error, closes dialog.
  const toastSpy = vi.spyOn(toastManager, "add");
  try {
    await using _dialog = await openDialog(
      {
        projects: [primary, api],
        managedProjectIds: [api.id],
      },
      {
        removedProjectIds: [api.id],
        remainingProjectId: primary.id,
        removingPrimary: false,
        initialStep: "delete-disposition",
        onRemoved,
      },
    );

    state.deleteProject.mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail(new Error("Project still busy"))),
    );
    await page.getByTestId("super-project-delete-conversation-option").click();
    await page.getByTestId("super-project-also-remove-project-checkbox").click();
    await page.getByTestId("super-project-confirm-delete-button").click();

    expect(state.deleteThread).toHaveBeenCalledTimes(1);
    expect(state.deleteProject).toHaveBeenCalledTimes(1);
    expect(onRemoved).toHaveBeenCalledTimes(1);
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "error",
        title: "Conversation deleted, but could not remove project",
        description: "Project still busy",
      }),
    );
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  } finally {
    toastSpy.mockRestore();
  }

  // Scratch remaining project hides the project removal checkbox; subagent does not open dialog.
  {
    await using _dialog = await openDialog(
      {
        projects: [scratch, api],
        projectId: scratch.id,
        managedProjectIds: [api.id],
      },
      {
        removedProjectIds: [api.id],
        remainingProjectId: scratch.id,
        removingPrimary: false,
        initialStep: "delete-disposition",
      },
    );

    await page.getByTestId("super-project-delete-conversation-option").click();
    await expect
      .element(page.getByTestId("super-project-also-remove-project-checkbox"))
      .not.toBeInTheDocument();
  }

  {
    await using _dialog = await openDialog(
      {
        projects: [primary, api],
        managedProjectIds: [api.id],
        subagent: true,
      },
      {
        removedProjectIds: [api.id],
        remainingProjectId: primary.id,
        removingPrimary: false,
        initialStep: "keep-or-delete",
      },
    );

    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  }
});
