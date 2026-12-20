import "~/index.css";
import { RegistryContext } from "@effect/atom-react";
import { scopedThreadKey } from "@zerocode/client-runtime/environment";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@zerocode/client-runtime/state/shell";
import {
  EnvironmentId,
  ProjectId,
  THREAD_MANAGED_PROJECTS_MAX,
  ThreadId,
  type EditorId,
  type ScopedThreadRef,
} from "@zerocode/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  projects: [] as Array<EnvironmentProject>,
  thread: null as EnvironmentThreadShell | null,
  canOperate: true,
  setManagedProjects:
    vi.fn<
      (payload: {
        environmentId: EnvironmentId;
        input: { threadId: ThreadId; managedProjectIds: ReadonlyArray<ProjectId> };
      }) => Promise<AsyncResult.AsyncResult<void, unknown>>
    >(),
  openInEditor:
    vi.fn<
      (payload: {
        environmentId: EnvironmentId;
        input: { cwd: string; editor: EditorId; reveal?: boolean };
      }) => Promise<AsyncResult.AsyncResult<void, unknown>>
    >(),
}));

vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () => state.projects,
  useThreadShell: () => state.thread,
  useQuietThreadShell: () => state.thread,
  useServerConfigs: () =>
    new Map([[EnvironmentId.make("env-1"), { scratchWorkspaceRoot: "/scratch" } as never]]),
}));

vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => state.canOperate,
  readEnvironmentScope: () => state.canOperate,
}));

vi.mock(import("~/state/use-orchestration-command"), async (original) => ({
  ...(await original()),
  useOrchestrationCommand: (() => state.setManagedProjects) as never,
}));

vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => state.openInEditor) as never,
}));

vi.mock(import("~/remoteOpen"), async (original) => ({
  ...(await original()),
  useRemoteOpenState: () => ({ mode: "local-exec" as const }),
}));

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { makeThreadFixture } from "~/test-fixtures";
import { useUiStateStore } from "~/uiStateStore";
import { act, render } from "../../../test/render";
import {
  closeSuperProjectDissolveDialog,
  openManageProjectsDialog,
  superProjectDissolvePromptAtom,
} from "./managedProjectsDialogState";
import { ThreadManagedProjectsDialogHost } from "./ThreadManagedProjectsDialog";
import { ThreadManagedProjectsSection } from "./ThreadManagedProjectsSection";

const ENV_ID = EnvironmentId.make("env-1");
const OTHER_ENV_ID = EnvironmentId.make("env-2");
const PRIMARY_PROJECT_ID = ProjectId.make("proj-primary");
const THREAD_ID = ThreadId.make("thread-1");
const THREAD_REF: ScopedThreadRef = { environmentId: ENV_ID, threadId: THREAD_ID };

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
    managedProjectIds?: ReadonlyArray<ProjectId>;
    subagent?: boolean;
    canOperate?: boolean;
  },
  options: { readonly resetRegistry?: boolean } = {},
) {
  state.projects = input.projects;
  state.canOperate = input.canOperate ?? true;
  state.thread = makeThreadFixture({
    environmentId: ENV_ID,
    id: THREAD_ID,
    projectId: PRIMARY_PROJECT_ID,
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
  state.setManagedProjects.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.openInEditor.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  if (options.resetRegistry !== false) {
    closeSuperProjectDissolveDialog();
    appAtomRegistry.reset();
    useUiStateStore.setState({ keptSuperProjectThreadKeys: [] });
  }
}

async function openDialog(input: Parameters<typeof setup>[0]) {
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
        <ThreadManagedProjectsDialogHost />
      </RegistryContext.Provider>,
    ),
  );
  await act(() => openManageProjectsDialog(THREAD_REF));
  const owned = stack.move();
  return {
    ...screen,
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

it("filters eligible projects, allows detaching archived projects, searches, clears, and saves", async () => {
  const primary = makeProject("proj-primary", "Primary App");
  const api = makeProject("proj-api", "API Service", { workspaceRoot: "/work/backend/api" });
  const web = makeProject("proj-web", "Web App", { workspaceRoot: "/work/frontend/web" });
  const archivedAttached = makeProject("proj-old", "Legacy Core", {
    archivedAt: "2026-01-02T00:00:00.000Z",
  });
  const archivedUnattached = makeProject("proj-hidden", "Hidden Archive", {
    archivedAt: "2026-01-02T00:00:00.000Z",
  });
  const otherEnv = makeProject("proj-remote", "Remote Repo", { environmentId: OTHER_ENV_ID });

  await using _dialog = await openDialog({
    projects: [primary, api, web, archivedAttached, archivedUnattached, otherEnv],
    managedProjectIds: [archivedAttached.id],
  });

  await expect.element(page.getByText("Primary: Primary App")).toBeVisible();
  await expect.element(page.getByTestId("managed-projects-count")).toHaveTextContent("1 / 16");
  await expect.element(page.getByRole("checkbox", { name: /Legacy Core/ })).toBeChecked();
  await expect.element(page.getByRole("checkbox", { name: /API Service/ })).not.toBeChecked();
  await expect.element(page.getByRole("checkbox", { name: /Primary App/ })).not.toBeInTheDocument();
  await expect
    .element(page.getByRole("checkbox", { name: /Hidden Archive/ }))
    .not.toBeInTheDocument();
  await expect.element(page.getByRole("checkbox", { name: /Remote Repo/ })).not.toBeInTheDocument();

  const search = page.getByRole("searchbox", { name: "Search projects" });
  await search.fill("backend");
  await expect.element(page.getByRole("checkbox", { name: /API Service/ })).toBeVisible();
  await expect.element(page.getByRole("checkbox", { name: /Web App/ })).not.toBeInTheDocument();

  await page.getByRole("checkbox", { name: /API Service/ }).click();
  await expect.element(page.getByTestId("managed-projects-count")).toHaveTextContent("2 / 16");

  await search.fill("");
  await page.getByRole("checkbox", { name: /Legacy Core/ }).click();
  await expect.element(page.getByTestId("managed-projects-count")).toHaveTextContent("1 / 16");

  await page.getByRole("button", { name: "Save" }).click();
  expect(state.setManagedProjects).toHaveBeenCalledExactlyOnceWith({
    environmentId: ENV_ID,
    input: {
      threadId: THREAD_ID,
      managedProjectIds: [api.id],
    },
  });
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
});

it("enforces THREAD_MANAGED_PROJECTS_MAX and opens the dissolution dialog when Clear is saved", async () => {
  const primary = makeProject("proj-primary", "Primary");
  const extras = Array.from({ length: THREAD_MANAGED_PROJECTS_MAX + 1 }, (_, index) =>
    makeProject(`proj-${index + 1}`, `Project ${String(index + 1).padStart(2, "0")}`),
  );
  const initialSelected = extras.slice(0, THREAD_MANAGED_PROJECTS_MAX).map((p) => p.id);
  const overflow = extras[THREAD_MANAGED_PROJECTS_MAX]!;

  await using _dialog = await openDialog({
    projects: [primary, ...extras],
    managedProjectIds: initialSelected,
  });

  await expect
    .element(page.getByTestId("managed-projects-count"))
    .toHaveTextContent(`${THREAD_MANAGED_PROJECTS_MAX} / ${THREAD_MANAGED_PROJECTS_MAX}`);
  await expect
    .element(page.getByRole("checkbox", { name: new RegExp(overflow.title) }))
    .toBeDisabled();

  await page.getByRole("button", { name: "Clear" }).click();
  await expect.element(page.getByTestId("managed-projects-count")).toHaveTextContent("0 / 16");
  await expect
    .element(page.getByRole("checkbox", { name: new RegExp(overflow.title) }))
    .not.toBeDisabled();

  await page.getByRole("button", { name: "Save" }).click();
  expect(state.setManagedProjects).not.toHaveBeenCalled();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  expect(appAtomRegistry.get(superProjectDissolvePromptAtom)).toEqual({
    threadRef: THREAD_REF,
    removedProjectIds: initialSelected,
    remainingProjectId: primary.id,
    removingPrimary: false,
    initialStep: "keep-or-delete",
  });
});

it("unmarks keptSuperProjectThreadKeys when saving a kept 1-project Super Project with a newly checked project", async () => {
  const primary = makeProject("proj-primary", "Primary App");
  const api = makeProject("proj-api", "API Service");
  const threadKey = scopedThreadKey(THREAD_REF);

  await using _dialog = await openDialog({
    projects: [primary, api],
    managedProjectIds: [],
  });
  useUiStateStore.getState().markSuperProjectKept(threadKey);
  expect(useUiStateStore.getState().keptSuperProjectThreadKeys).toContain(threadKey);

  await page.getByRole("checkbox", { name: /API Service/ }).click();
  await page.getByRole("button", { name: "Save" }).click();

  expect(state.setManagedProjects).toHaveBeenCalledExactlyOnceWith({
    environmentId: ENV_ID,
    input: {
      threadId: THREAD_ID,
      managedProjectIds: [api.id],
    },
  });
  expect(useUiStateStore.getState().keptSuperProjectThreadKeys).not.toContain(threadKey);
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
});

it("keeps the dialog open and shows an error when saving fails, and refuses to open for subagents", async () => {
  const primary = makeProject("proj-primary", "Primary");
  const api = makeProject("proj-api", "API Service");

  await using _dialog = await openDialog({
    projects: [primary, api],
  });
  state.setManagedProjects.mockResolvedValueOnce(
    AsyncResult.failure(Cause.fail(new Error("Managed project update rejected"))),
  );

  await page.getByRole("checkbox", { name: /API Service/ }).click();
  await page.getByRole("button", { name: "Save" }).click();

  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent("Managed project update rejected");
  await expect.element(page.getByRole("dialog")).toBeVisible();

  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();

  setup({ projects: [primary, api], subagent: true }, { resetRegistry: false });
  await act(() => openManageProjectsDialog(THREAD_REF));
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
});

it("lists and detaches managed projects in ThreadManagedProjectsSection and opens dialog from empty state", async () => {
  const primary = makeProject("proj-primary", "Primary");
  const api = makeProject("proj-api", "API Service", { workspaceRoot: "/work/team/api" });
  const web = makeProject("proj-web", "Web Client", { workspaceRoot: "/work/team/web" });

  setup({ projects: [primary, api, web], managedProjectIds: [api.id, web.id] });
  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <ThreadManagedProjectsSection
        environmentId={ENV_ID}
        threadId={THREAD_ID}
        projectId={PRIMARY_PROJECT_ID}
      />
      <ThreadManagedProjectsDialogHost />
    </RegistryContext.Provider>,
  );

  await expect.element(screen.getByText("Primary", { exact: true }).first()).toBeVisible();
  const primaryRow = screen.container.querySelector<HTMLElement>(
    `[data-testid="thread-details-managed-project-row"][data-super-project-member="primary"]`,
  );
  expect(primaryRow).not.toBeNull();
  await expect.element(screen.getByText("API Service")).toBeVisible();
  await expect.element(screen.getByText("Web Client")).toBeVisible();
  await expect.element(screen.getByText("…/team/api")).toBeVisible();

  // Clicking a project row filters the sidebar to that project and clicking again clears it.
  useUiStateStore.setState({ sidebarProjectScopeKeys: [] });
  await screen.getByRole("button", { name: /^API Service/ }).click();
  expect(useUiStateStore.getState().sidebarProjectScopeKeys).toHaveLength(1);
  await screen.getByRole("button", { name: /^API Service/ }).click();
  expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual([]);

  await screen.getByRole("button", { name: "Remove API Service from thread" }).click();
  expect(state.setManagedProjects).toHaveBeenCalledExactlyOnceWith({
    environmentId: ENV_ID,
    input: {
      threadId: THREAD_ID,
      managedProjectIds: [web.id],
    },
  });

  // Empty state with another eligible project shows compact Manage projects trigger.
  setup({ projects: [primary, api], managedProjectIds: [] }, { resetRegistry: false });
  await screen.rerender(
    <RegistryContext.Provider value={appAtomRegistry}>
      <ThreadManagedProjectsSection
        environmentId={ENV_ID}
        threadId={THREAD_ID}
        projectId={PRIMARY_PROJECT_ID}
      />
      <ThreadManagedProjectsDialogHost />
    </RegistryContext.Provider>,
  );
  await screen.getByTestId("thread-details-manage-projects-button").click();
  await expect.element(page.getByRole("dialog")).toBeVisible();
});

it("updates the leading project and clears a scratch coordinator without a dissolution prompt", async () => {
  const scratch = makeProject("proj-primary", "Scratch", { workspaceRoot: "/scratch" });
  const api = makeProject("api", "API");
  const web = makeProject("web", "Web");
  await using _dialog = await openDialog({
    projects: [scratch, api, web],
    managedProjectIds: [web.id, api.id],
  });
  await expect.element(page.getByText("Primary: Web")).toBeVisible();
  await expect.element(page.getByText(/No project|Scratch/)).not.toBeInTheDocument();
  await expect.element(page.getByTestId("managed-projects-count")).toHaveTextContent("2 / 16");
  await page.getByRole("checkbox", { name: /Web/ }).click();
  await expect.element(page.getByText("Primary: API")).toBeVisible();
  await page.getByRole("button", { name: "Clear" }).click();
  await expect.element(page.getByText(/Primary:/)).not.toBeInTheDocument();
  await page.getByRole("button", { name: "Save" }).click();
  expect(state.setManagedProjects).toHaveBeenCalledExactlyOnceWith({
    environmentId: ENV_ID,
    input: { threadId: THREAD_ID, managedProjectIds: [] },
  });
  expect(appAtomRegistry.get(superProjectDissolvePromptAtom)).toBeNull();
});

it("uses the only real member for editor actions and allows detaching it from a scratch thread", async () => {
  const scratch = makeProject("proj-primary", "Scratch", { isScratch: true });
  const api = makeProject("api", "API");
  const key = scopedThreadKey(THREAD_REF);
  setup({ projects: [scratch, api], managedProjectIds: [api.id] });
  useUiStateStore.getState().markSuperProjectKept(key);
  using _cleanup = {
    [Symbol.dispose]: () => {
      closeSuperProjectDissolveDialog();
      appAtomRegistry.reset();
      useUiStateStore.setState({ keptSuperProjectThreadKeys: [] });
    },
  };
  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <ThreadManagedProjectsSection
        environmentId={ENV_ID}
        threadId={THREAD_ID}
        projectId={PRIMARY_PROJECT_ID}
        availableEditors={["vscode", "cursor"]}
        showOpenInPicker
        primaryCwd="/scratch/thread"
      />
    </RegistryContext.Provider>,
  );
  const row = screen.getByTestId("thread-details-managed-project-row");
  await expect.element(row).toHaveAttribute("data-managed-project-id", api.id);
  await expect.element(row.getByText("Primary", { exact: true })).toBeVisible();
  await row.getByRole("button", { name: "Open API in editor" }).click();
  await page.getByRole("menuitem", { name: "VS Code" }).click();
  expect(state.openInEditor).toHaveBeenCalledExactlyOnceWith({
    environmentId: ENV_ID,
    input: { cwd: api.workspaceRoot, editor: "vscode" },
  });
  await row.getByRole("button", { name: "Remove API from thread" }).click();
  expect(state.setManagedProjects).toHaveBeenCalledExactlyOnceWith({
    environmentId: ENV_ID,
    input: { threadId: THREAD_ID, managedProjectIds: [] },
  });
  expect(appAtomRegistry.get(superProjectDissolvePromptAtom)).toBeNull();
  expect(useUiStateStore.getState().keptSuperProjectThreadKeys).not.toContain(key);
});

it("detaches directly with multiple managed projects and prompts dissolution for the last managed project", async () => {
  const primary = makeProject("proj-primary", "Primary");
  const api = makeProject("proj-api", "API Service", { workspaceRoot: "/work/team/api" });
  const web = makeProject("proj-web", "Web Client", { workspaceRoot: "/work/team/web" });

  setup({ projects: [primary, api, web], managedProjectIds: [api.id, web.id] });
  using _cleanup = {
    [Symbol.dispose]: () => {
      closeSuperProjectDissolveDialog();
      appAtomRegistry.reset();
      useUiStateStore.setState({ keptSuperProjectThreadKeys: [] });
    },
  };

  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <ThreadManagedProjectsSection
        environmentId={ENV_ID}
        threadId={THREAD_ID}
        projectId={PRIMARY_PROJECT_ID}
      />
    </RegistryContext.Provider>,
  );

  await screen.getByRole("button", { name: "Remove API Service from thread" }).click();
  expect(state.setManagedProjects).toHaveBeenCalledExactlyOnceWith({
    environmentId: ENV_ID,
    input: {
      threadId: THREAD_ID,
      managedProjectIds: [web.id],
    },
  });
  expect(appAtomRegistry.get(superProjectDissolvePromptAtom)).toBeNull();

  setup({ projects: [primary, api, web], managedProjectIds: [web.id] }, { resetRegistry: false });
  await screen.rerender(
    <RegistryContext.Provider value={appAtomRegistry}>
      <ThreadManagedProjectsSection
        environmentId={ENV_ID}
        threadId={THREAD_ID}
        projectId={PRIMARY_PROJECT_ID}
      />
    </RegistryContext.Provider>,
  );

  await screen.getByRole("button", { name: "Remove Web Client from thread" }).click();
  expect(state.setManagedProjects).not.toHaveBeenCalled();
  expect(appAtomRegistry.get(superProjectDissolvePromptAtom)).toEqual({
    threadRef: THREAD_REF,
    removedProjectIds: [web.id],
    remainingProjectId: PRIMARY_PROJECT_ID,
    removingPrimary: false,
    initialStep: "keep-or-delete",
  });
});

it("renders kept 1-project Super Project section with primary project and Delete Super Project trigger", async () => {
  const primary = makeProject("proj-primary", "Primary App", {
    workspaceRoot: "/work/acme/primary",
  });
  const threadKey = scopedThreadKey(THREAD_REF);

  setup({ projects: [primary], managedProjectIds: [] });
  useUiStateStore.getState().markSuperProjectKept(threadKey);
  using _cleanup = {
    [Symbol.dispose]: () => {
      closeSuperProjectDissolveDialog();
      appAtomRegistry.reset();
      useUiStateStore.setState({ keptSuperProjectThreadKeys: [] });
    },
  };

  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <ThreadManagedProjectsSection
        environmentId={ENV_ID}
        threadId={THREAD_ID}
        projectId={PRIMARY_PROJECT_ID}
      />
    </RegistryContext.Provider>,
  );

  await expect.element(screen.getByRole("heading", { name: "Super Project" })).toBeVisible();
  const row = screen.getByTestId("thread-details-managed-project-row");
  await expect.element(row).toBeVisible();
  await expect.element(row.getByText("Primary App")).toBeVisible();
  await expect.element(row.getByText("…/acme/primary")).toBeVisible();
  await expect.element(row.getByText("Primary", { exact: true })).toBeVisible();

  const deleteButton = screen.getByTestId("thread-details-delete-super-project-button");
  await expect.element(deleteButton).toBeVisible();
  await expect.element(deleteButton).toHaveTextContent("Delete Super Project");
  await deleteButton.click();

  expect(appAtomRegistry.get(superProjectDissolvePromptAtom)).toEqual({
    threadRef: THREAD_REF,
    removedProjectIds: [],
    remainingProjectId: PRIMARY_PROJECT_ID,
    removingPrimary: false,
    initialStep: "delete-disposition",
  });
});

it("opens any managed or primary project in VS Code or another editor directly from its Super Project row", async () => {
  const primary = makeProject("proj-primary", "Primary App", {
    workspaceRoot: "/work/team/primary",
  });
  const api = makeProject("proj-api", "API Service", { workspaceRoot: "/work/team/api" });
  const web = makeProject("proj-web", "Web Client", { workspaceRoot: "/work/team/web" });

  setup({ projects: [primary, api, web], managedProjectIds: [api.id, web.id] });
  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <ThreadManagedProjectsSection
        environmentId={ENV_ID}
        threadId={THREAD_ID}
        projectId={PRIMARY_PROJECT_ID}
        availableEditors={["vscode", "cursor", "file-manager"]}
        showOpenInPicker
        primaryCwd="/work/worktrees/primary-wt"
      />
    </RegistryContext.Provider>,
  );

  await screen.getByRole("button", { name: "Open API Service in editor" }).click();
  await page
    .getByRole("menu", { name: "Open API Service in editor" })
    .getByRole("menuitem", { name: "VS Code" })
    .click();
  expect(state.openInEditor).toHaveBeenLastCalledWith({
    environmentId: ENV_ID,
    input: { cwd: "/work/team/api", editor: "vscode" },
  });

  await screen.getByRole("button", { name: "Open Web Client in editor" }).click();
  await page
    .getByRole("menu", { name: "Open Web Client in editor" })
    .getByRole("menuitem", { name: "Cursor" })
    .click();
  expect(state.openInEditor).toHaveBeenLastCalledWith({
    environmentId: ENV_ID,
    input: { cwd: "/work/team/web", editor: "cursor" },
  });

  // Primary row respects the active thread worktree cwd when provided.
  await screen.getByRole("button", { name: "Open Primary App in editor" }).click();
  await page
    .getByRole("menu", { name: "Open Primary App in editor" })
    .getByRole("menuitem", { name: "VS Code" })
    .click();
  expect(state.openInEditor).toHaveBeenLastCalledWith({
    environmentId: ENV_ID,
    input: { cwd: "/work/worktrees/primary-wt", editor: "vscode" },
  });
});

it("collapses overflow projects behind Show more in ThreadManagedProjectsSection when a Super Project has more than 4 projects", async () => {
  const primary = makeProject("proj-primary", "Primary App");
  const extras = [
    makeProject("proj-1", "Web App"),
    makeProject("proj-2", "API Service"),
    makeProject("proj-3", "Billing Worker"),
    makeProject("proj-4", "Mobile Client"),
    makeProject("proj-5", "Docs Site"),
  ];

  setup({
    projects: [primary, ...extras],
    managedProjectIds: extras.map((project) => project.id),
  });
  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <ThreadManagedProjectsSection
        environmentId={ENV_ID}
        threadId={THREAD_ID}
        projectId={PRIMARY_PROJECT_ID}
      />
    </RegistryContext.Provider>,
  );

  await expect.element(screen.getByText("Primary App")).toBeVisible();
  await expect.element(screen.getByText("Web App")).toBeVisible();
  await expect.element(screen.getByText("API Service")).toBeVisible();
  await expect.element(screen.getByText("Billing Worker")).toBeVisible();
  await expect.element(screen.getByText("Mobile Client")).not.toBeInTheDocument();
  await expect.element(screen.getByText("Docs Site")).not.toBeInTheDocument();

  const showMore = screen.getByRole("button", { name: "Show 2 more" });
  await expect.element(showMore).toBeVisible();
  await showMore.click();

  await expect.element(screen.getByText("Mobile Client")).toBeVisible();
  await expect.element(screen.getByText("Docs Site")).toBeVisible();

  const showLess = screen.getByRole("button", { name: "Show less" });
  await expect.element(showLess).toBeVisible();
  await showLess.click();

  await expect.element(screen.getByText("Mobile Client")).not.toBeInTheDocument();
  await expect.element(screen.getByText("Docs Site")).not.toBeInTheDocument();
});
