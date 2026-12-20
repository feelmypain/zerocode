import { scopedThreadKey } from "@zerocode/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@zerocode/contracts";
import type { EnvironmentProject } from "@zerocode/client-runtime/state/models";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

const persisted = vi.hoisted(() => ({ title: "" }));
const openMenu = vi.hoisted(() => vi.fn());
const openManageProjects = vi.hoisted(() => vi.fn());
const entitiesState = vi.hoisted(() => ({
  shell: null as unknown,
  projects: [] as Array<EnvironmentProject>,
}));
vi.mock(import("../../state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  useQuietThreadShell: (() => entitiesState.shell) as never,
  useProjects: () => entitiesState.projects,
  useServerConfigs: () => new Map(),
}));
vi.mock(import("./managedProjectsDialogState"), async (importOriginal) => ({
  ...(await importOriginal()),
  openManageProjectsDialog: openManageProjects,
}));
vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));
vi.mock(import("../../state/use-orchestration-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useOrchestrationCommand: (() =>
    async ({ input }: { input: { title: string } }) => {
      persisted.title = input.title;
      return { _tag: "Success" };
    }) as never,
}));
vi.mock(import("~/hooks/useThreadActionMenu"), () => ({
  useThreadActionMenu: () => ({ openMenu, closeMenu: () => {}, readMenu: () => null }),
}));

import { useUiStateStore } from "~/uiStateStore";
import { render, stubGlobal } from "../../../test/render";
import { ChatHeader } from "./ChatHeader";

function header(
  title: string,
  activeProject: EnvironmentProject | null = null,
  onNewThreadInProject = () => {},
) {
  return (
    <>
      <ChatHeader
        activeThreadEnvironmentId={EnvironmentId.make("environment")}
        activeThreadId={ThreadId.make("thread")}
        activeThreadTitle={title}
        isServerThread
        activeProject={activeProject}
        parentThreadLink={null}
        onOpenThread={() => {}}
        rightPanelOpen={false}
        onNewThreadInProject={onNewThreadInProject}
      />
      <div tabIndex={0}>Outside rename</div>
    </>
  );
}

it.each(["blur", "Enter"] as const)(
  "preserves a concurrent title update when an untouched rename ends with %s",
  async (finish) => {
    persisted.title = "New thread";
    await using screen = await render(header(persisted.title));
    await screen.getByRole("button", { name: "Thread actions for New thread" }).dblClick();
    const input = screen.getByRole("textbox", { name: "Thread title" });
    await expect.element(input).toHaveValue("New thread");

    persisted.title = "Fix login redirect";
    await screen.rerender(header(persisted.title));
    if (finish === "Enter") await userEvent.keyboard("{Enter}");
    else await screen.getByText("Outside rename").click();

    await expect.element(input).not.toBeInTheDocument();
    expect(persisted.title).toBe("Fix login redirect");

    await screen.rerender(header(persisted.title));
    await screen.getByRole("button", { name: "Thread actions for Fix login redirect" }).dblClick();
    await screen.getByRole("textbox", { name: "Thread title" }).fill("My edited title");
    persisted.title = "Another concurrent title";
    await screen.rerender(header(persisted.title));
    await userEvent.keyboard("{Enter}");
    await expect
      .element(screen.getByRole("textbox", { name: "Thread title" }))
      .not.toBeInTheDocument();
    expect(persisted.title).toBe("My edited title");
  },
);

it("opens the thread menu on a desktop title click without waiting", async () => {
  openMenu.mockClear();
  using _bridge = stubGlobal("desktopBridge", {});
  await using screen = await render(header("New thread"));
  await screen.getByRole("button", { name: "Thread actions for New thread" }).click();
  expect(openMenu).toHaveBeenCalledOnce();
});

it("keeps the Escape that cancels a rename from also reaching window shortcuts", async () => {
  persisted.title = "New thread";
  await using screen = await render(header(persisted.title));
  await screen.getByRole("button", { name: "Thread actions for New thread" }).dblClick();
  const input = screen.getByRole("textbox", { name: "Thread title" });
  await input.fill("Unsaved title");

  // The thread find bar closes from a window keydown listener that skips handled events.
  const windowEscapes: boolean[] = [];
  const recordEscape = (event: KeyboardEvent) => {
    if (event.key === "Escape") windowEscapes.push(event.defaultPrevented);
  };
  window.addEventListener("keydown", recordEscape);
  using _listener = {
    [Symbol.dispose]: () => window.removeEventListener("keydown", recordEscape),
  };
  await userEvent.keyboard("{Escape}");

  await expect.element(input).not.toBeInTheDocument();
  expect(persisted.title).toBe("New thread");
  expect(windowEscapes).toEqual([true]);
});

it("spaces the ephemeral badge away from the thread title", async () => {
  await using screen = await render(
    <ChatHeader
      activeThreadEnvironmentId={EnvironmentId.make("environment")}
      activeThreadId={ThreadId.make("thread")}
      activeThreadTitle="New thread"
      activeThreadEphemeral
      isServerThread={false}
      activeProject={null}
      parentThreadLink={null}
      onOpenThread={() => {}}
      rightPanelOpen={false}
      onNewThreadInProject={() => {}}
    />,
  );
  const badge = screen.getByTestId("chat-header-ephemeral-badge");
  await expect.element(badge).toBeInTheDocument();
  expect(badge.element().closest('[aria-current="page"]')).toHaveClass("gap-2");
});

it("updates project title and icon when the thread moves to another project", async () => {
  const environmentId = EnvironmentId.make("environment");
  const scratchProject: EnvironmentProject = {
    id: ProjectId.make("scratch"),
    environmentId,
    title: "Scratch",
    workspaceRoot: "/scratch",
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
    isScratch: true,
    projectIcon: { kind: "emoji", emoji: "📝" },
  };
  const targetProject: EnvironmentProject = {
    id: ProjectId.make("zerocode"),
    environmentId,
    title: "ZeroCode",
    workspaceRoot: "/ZeroCode",
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
    projectIcon: { kind: "emoji", emoji: "⚡" },
  };

  const renderFor = (project: EnvironmentProject) => (
    <ChatHeader
      activeThreadEnvironmentId={environmentId}
      activeThreadId={ThreadId.make("thread")}
      activeThreadTitle="Thread"
      isServerThread
      activeProject={project}
      parentThreadLink={null}
      onOpenThread={() => {}}
      rightPanelOpen={false}
      onNewThreadInProject={() => {}}
    />
  );

  await using screen = await render(renderFor(scratchProject));
  await expect
    .element(screen.getByRole("button", { name: "New thread in No project" }))
    .toBeVisible();
  await expect.element(screen.getByText("No project")).toBeVisible();
  await expect.element(screen.getByText("📝")).toBeVisible();

  await screen.rerender(renderFor(targetProject));
  await expect
    .element(screen.getByRole("button", { name: "New thread in ZeroCode" }))
    .toBeVisible();
  await expect.element(screen.getByText("ZeroCode")).toBeVisible();
  await expect.element(screen.getByText("⚡")).toBeVisible();
});

it("shows an interactive managed projects badge for non-subagent server threads and opens the dialog on click", async () => {
  const environmentId = EnvironmentId.make("environment");
  const threadId = ThreadId.make("thread");
  const apiProject: EnvironmentProject = {
    id: ProjectId.make("api"),
    environmentId,
    title: "API",
    workspaceRoot: "/work/api",
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
  const webProject: EnvironmentProject = {
    id: ProjectId.make("web"),
    environmentId,
    title: "Web",
    workspaceRoot: "/work/web",
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
  entitiesState.projects = [apiProject, webProject];
  entitiesState.shell = {
    id: threadId,
    environmentId,
    projectId: ProjectId.make("primary"),
    managedProjectIds: [apiProject.id, webProject.id],
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
  };
  openManageProjects.mockClear();
  using _reset = {
    [Symbol.dispose]: () => {
      entitiesState.shell = null;
      entitiesState.projects = [];
    },
  };

  await using screen = await render(header("Super thread"));
  const badge = screen.getByTestId("chat-header-managed-projects-badge");
  await expect.element(badge).toHaveTextContent("+2");
  await badge.click();
  expect(openManageProjects).toHaveBeenCalledExactlyOnceWith({ environmentId, threadId });

  entitiesState.shell = {
    id: threadId,
    environmentId,
    projectId: ProjectId.make("primary"),
    managedProjectIds: [apiProject.id],
    lineage: {
      rootThreadId: ThreadId.make("parent"),
      parentThreadId: ThreadId.make("parent"),
      relationshipToParent: "subagent",
    },
  };
  await screen.rerender(header("Subagent thread"));
  await expect
    .element(screen.getByTestId("chat-header-managed-projects-badge"))
    .not.toBeInTheDocument();
});

it("shows a kept 1-project Super Project badge on a single-project server thread and opens the dialog on click", async () => {
  const environmentId = EnvironmentId.make("environment");
  const threadId = ThreadId.make("thread");
  const threadKey = scopedThreadKey({ environmentId, threadId });
  entitiesState.shell = {
    id: threadId,
    environmentId,
    projectId: ProjectId.make("primary"),
    managedProjectIds: [],
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
  };
  useUiStateStore.getState().markSuperProjectKept(threadKey);
  openManageProjects.mockClear();
  using _reset = {
    [Symbol.dispose]: () => {
      entitiesState.shell = null;
      entitiesState.projects = [];
      useUiStateStore.setState({ keptSuperProjectThreadKeys: [] });
    },
  };

  await using screen = await render(header("Kept Super Project thread"));
  const badge = screen.getByTestId("chat-header-managed-projects-badge");
  await expect.element(badge).toHaveTextContent("1");
  await expect.element(badge).toHaveAttribute("aria-label", "Manage Super Project (1 project)");
  await badge.click();
  expect(openManageProjects).toHaveBeenCalledExactlyOnceWith({ environmentId, threadId });

  entitiesState.shell = {
    id: threadId,
    environmentId,
    projectId: ProjectId.make("primary"),
    managedProjectIds: [],
    lineage: {
      rootThreadId: ThreadId.make("parent"),
      parentThreadId: ThreadId.make("parent"),
      relationshipToParent: "subagent",
    },
  };
  await screen.rerender(header("Subagent thread"));
  await expect
    .element(screen.getByTestId("chat-header-managed-projects-badge"))
    .not.toBeInTheDocument();
});

function setupScratchCoordinator(ephemeral: boolean) {
  const environmentId = EnvironmentId.make("environment");
  const threadId = ThreadId.make("thread");
  const api: EnvironmentProject = {
    id: ProjectId.make("api"),
    environmentId,
    title: "API",
    workspaceRoot: "/work/api",
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
  const scratch: EnvironmentProject = {
    ...api,
    id: ProjectId.make("scratch"),
    title: "Scratch",
    workspaceRoot: "/scratch",
    isScratch: true,
    projectIcon: { kind: "emoji", emoji: "📝" },
  };
  const shell = {
    id: threadId,
    environmentId,
    projectId: scratch.id,
    managedProjectIds: [api.id],
    ephemeral,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
  };
  entitiesState.projects = [scratch, api];
  entitiesState.shell = shell;
  return {
    api,
    scratch,
    shell,
    environmentId,
    threadId,
    [Symbol.dispose]: () => {
      entitiesState.shell = null;
      entitiesState.projects = [];
      useUiStateStore.setState({ keptSuperProjectThreadKeys: [] });
    },
  };
}

it("links a scratch coordinator to its first real member and drops the badge after detaching it", async () => {
  using fixture = setupScratchCoordinator(false);
  const { scratch, api, shell, environmentId, threadId } = fixture;
  const newThread = vi.fn();
  await using screen = await render(header("Platform", scratch, newThread));
  const badge = screen.getByTestId("chat-header-managed-projects-badge");
  await expect.element(badge).toHaveAttribute("aria-label", "Manage Super Project (1 project)");
  await screen.getByRole("button", { name: "New thread in API" }).click();
  expect(newThread).toHaveBeenCalledExactlyOnceWith({ environmentId, projectId: api.id });

  entitiesState.shell = { ...shell, managedProjectIds: [] };
  useUiStateStore.getState().markSuperProjectKept(scopedThreadKey({ environmentId, threadId }));
  await screen.rerender(header("Scratch", scratch, newThread));
  await expect.element(badge).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: "New thread in No project" }))
    .toBeVisible();
});

it("hides project breadcrumb, managed projects badge, and draft project settings on ephemeral chats", async () => {
  using fixture = setupScratchCoordinator(true);
  const { scratch: scratchProject, environmentId, threadId } = fixture;
  useUiStateStore.getState().markSuperProjectKept(scopedThreadKey({ environmentId, threadId }));
  const showContextMenu = vi.fn(async () => null);
  using _bridge = stubGlobal("desktopBridge", {
    contextMenu: { show: showContextMenu, close: () => {} },
  });
  const renderHeader = (options: { isServerThread: boolean; activeThreadEphemeral: boolean }) => (
    <ChatHeader
      activeThreadEnvironmentId={environmentId}
      activeThreadId={threadId}
      activeThreadTitle="Quick question"
      activeThreadEphemeral={options.activeThreadEphemeral}
      isServerThread={options.isServerThread}
      activeProject={scratchProject}
      parentThreadLink={null}
      onOpenThread={() => {}}
      rightPanelOpen={false}
      onNewThreadInProject={() => {}}
      onOpenProjectSettings={() => {}}
    />
  );

  await using screen = await render(
    renderHeader({ isServerThread: true, activeThreadEphemeral: true }),
  );
  await expect.element(screen.getByTestId("chat-header-ephemeral-badge")).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "New thread in No project" }))
    .not.toBeInTheDocument();
  await expect.element(screen.getByText("No project")).not.toBeInTheDocument();
  await expect
    .element(screen.getByTestId("chat-header-managed-projects-badge"))
    .not.toBeInTheDocument();

  // Ephemeral draft header context menu does not offer Project settings.
  await screen.rerender(renderHeader({ isServerThread: false, activeThreadEphemeral: true }));
  screen
    .getByText("Quick question")
    .element()
    .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  expect(showContextMenu).not.toHaveBeenCalled();

  entitiesState.shell = { ...fixture.shell, ephemeral: false };
  await screen.rerender(renderHeader({ isServerThread: true, activeThreadEphemeral: false }));
  await expect.element(screen.getByRole("button", { name: "New thread in API" })).toBeVisible();
});
