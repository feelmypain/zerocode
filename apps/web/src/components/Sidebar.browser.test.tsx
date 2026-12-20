import appCss from "../index.css?inline";
import type { EnvironmentServerConfig } from "@zerocode/client-runtime/connection";
import {
  scopeProjectRef,
  scopedThreadKey,
  scopeThreadRef,
} from "@zerocode/client-runtime/environment";
import * as shelfHooks from "../state/olderSettledShelf";
import { createWorkspaceFocusController, workspaceAreaProps } from "../lib/workspaceFocus";
import type { EnvironmentThreadShell } from "@zerocode/client-runtime/state/shell";
import { threadKey } from "@zerocode/client-runtime/state/entities";
import {
  DEFAULT_CLIENT_SETTINGS,
  type ContextMenuItem,
  EnvironmentId,
  type LocalApi,
  ProjectId,
  ThreadId,
  type ScopedThreadRef,
} from "@zerocode/contracts";
import { isMacPlatform } from "@zerocode/shared/keybindings";
import type { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../test/render";
import { openCommandPalette } from "../commandPaletteBus";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { makeThreadFixture } from "../test-fixtures";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { useScratchProject } from "../hooks/useScratchProject";
import { useNowMinute } from "../hooks/useNowMinute";
import { __setClientSettingsForTests, getClientSettings } from "../hooks/useSettings";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  readThreadShell,
  useDelegatedUnderParent,
  useProjects,
  useServerConfigs,
  useQuietThreadShells,
} from "../state/entities";
import { useConnectedEnvironmentIds, usePrimaryEnvironmentId } from "../state/environments";
import { projectEnvironment } from "../state/projects";
import { threadEnvironment } from "../state/threads";
import { environmentServerConfigsAtom } from "../state/server";
import { readEnvironmentScope, useEnvironmentScope } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { useTerminalUiStateStore } from "../terminalUiStateStore";
import { useUiStateStore } from "../uiStateStore";
import { readLocalApi } from "../localApi";
import type { Project } from "../types";
import Sidebar from "./Sidebar";
import { THREAD_JUMP_HINT_SHOW_DELAY_MS } from "./Sidebar.logic";
import { SortableThreadRow } from "./sidebar/SidebarThreadRow";
import { endSuperProjectDrag } from "./sidebar/superProjectDrag";
import { SidebarProvider } from "./ui/sidebar";
import {
  openManageProjectsDialog,
  openSuperProjectDissolveDialog,
} from "./chat/managedProjectsDialogState";

vi.mock(import("../state/olderSettledShelf"), async (original) => {
  const actual = await original();
  return { ...actual, useOlderSettledShelf: vi.fn(actual.useOlderSettledShelf) };
});
vi.mock("../state/entities", { spy: true });
vi.mock("../state/environments", { spy: true });
vi.mock("../hooks/useHandleNewThread", { spy: true });
vi.mock("../hooks/useScratchProject", { spy: true });
vi.mock("../hooks/useNowMinute", { spy: true });
vi.mock("../hooks/useThreadRouteTarget", { spy: true });
vi.mock("./sidebar/SidebarThreadRow", { spy: true });
vi.mock("./chat/managedProjectsDialogState", { spy: true });
vi.mock("../state/session", { spy: true });
vi.mock("../state/use-orchestration-command", { spy: true });
vi.mock("../state/use-atom-command", { spy: true });
vi.mock("../localApi", { spy: true });
vi.mock(import("../state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@zerocode/shared/keybindings");
  // The desktop defaults: holding Mod alone already matches a thread jump.
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "mod+1", command: "thread.jump.1" },
    { key: "mod+2", command: "thread.jump.2" },
    { key: "mod+shift+[", command: "thread.previous" },
  ]);
  return {
    ...(await original()),
    primaryServerKeybindingsAtom: Atom.make(keybindings),
    environmentServerConfigsAtom: Atom.make<ReadonlyMap<EnvironmentId, EnvironmentServerConfig>>(
      new Map(),
    ).pipe(Atom.keepAlive) as never,
  };
});
vi.mock("../commandPaletteBus", () => ({
  openCommandPalette: vi.fn(),
  isCommandPaletteOpen: () => false,
}));
vi.mock("./sidebar/SidebarChrome", () => ({
  SidebarChromeHeader: () => null,
  SidebarChromeFooter: () => null,
}));

function project(id: string): Project {
  return {
    id: ProjectId.make(id),
    environmentId: EnvironmentId.make("local"),
    title: id,
    workspaceRoot: `/projects/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
}

describe("sidebar header new thread", () => {
  it.each([
    { mode: "normal", count: 2, shift: false, picker: true },
    { mode: "boring", count: 2, shift: false, picker: true },
    { mode: "boring", count: 2, shift: true, picker: false },
    { mode: "boring", count: 1, shift: false, picker: false },
  ] as const)("$mode sidebar, $count projects, shift=$shift: picker=$picker", async (scenario) => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: scenario.mode === "boring",
    });
    const projects = [project("active"), project("idle")].slice(0, scenario.count);
    const currentProjectRef = {
      environmentId: projects[0]!.environmentId,
      projectId: projects[0]!.id,
    };
    const startThread = vi.fn().mockResolvedValue(null);
    vi.mocked(useProjects).mockReturnValue(projects);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: currentProjectRef,
      defaultProjectFallbackReady: true,
      handleNewThread: startThread,
      routeDraftId: null,
      routeThreadRef: null,
    });
    vi.mocked(openCommandPalette).mockClear();
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "New thread", exact: true }), {
      modifiers: scenario.shift ? ["Shift"] : [],
    });

    if (scenario.picker) {
      expect(openCommandPalette).toHaveBeenCalledExactlyOnceWith({ open: "new-thread-in" });
      expect(startThread).not.toHaveBeenCalled();
    } else {
      expect(openCommandPalette).not.toHaveBeenCalled();
      expect(startThread).toHaveBeenCalledTimes(1);
      expect(startThread.mock.calls[0]?.[0]).toEqual(currentProjectRef);
    }
  });

  it("opens a scratch No project conversation when clicking New Conversation if scratch is available, and falls back to home otherwise", async () => {
    using stack = new DisposableStack();
    const activeProject = project("active");
    const previousUseScratch = vi.mocked(useScratchProject).getMockImplementation();
    stack.defer(() => {
      if (previousUseScratch) vi.mocked(useScratchProject).mockImplementation(previousUseScratch);
      else vi.mocked(useScratchProject).mockReset();
    });
    const startScratchThread = vi.fn().mockResolvedValue(undefined);
    const scratchEnvironmentId = vi.fn().mockReturnValue(activeProject.environmentId);
    vi.mocked(useScratchProject).mockReturnValue({
      scratchWorkspaceRootFor: vi.fn().mockReturnValue("/scratch"),
      scratchEnvironmentId,
      openScratchProject: vi.fn().mockResolvedValue(null),
      startScratchThread,
    });
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: null,
    });
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
      { router: "/local/thread-0" },
    );
    const navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);

    const button = screen.getByRole("button", { name: "New Conversation", exact: true });
    await userEvent.click(button);

    expect(startScratchThread).toHaveBeenCalledExactlyOnceWith(activeProject.environmentId);
    expect(navigate).not.toHaveBeenCalled();

    scratchEnvironmentId.mockReturnValueOnce(null);
    await userEvent.click(button);
    expect(navigate).toHaveBeenCalledExactlyOnceWith({ to: "/" });
  });
});

// regression: #41549 a grouped project's folder New thread went to the primary copy
describe("sidebar project folder new thread", () => {
  it("starts in the copy of the viewed thread, as the new-thread shortcut does", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });
    const primary = EnvironmentId.make("local");
    const dev1 = EnvironmentId.make("dev1");
    const repositoryIdentity = {
      canonicalKey: "github.com/acme/demo-repo",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://github.com/acme/demo-repo.git",
      },
      displayName: "acme/demo-repo",
    };
    const primaryCopy = { ...project("demo-primary"), repositoryIdentity };
    const dev1Copy = {
      ...project("demo-dev1"),
      environmentId: dev1,
      repositoryIdentity,
    };
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(primary);
    vi.mocked(useConnectedEnvironmentIds).mockReturnValue([primary, dev1]);
    vi.mocked(useProjects).mockReturnValue([primaryCopy, dev1Copy]);
    const dev1Thread = makeThreadFixture({
      environmentId: dev1,
      id: ThreadId.make("dev1-thread"),
      projectId: dev1Copy.id,
      title: "dev1 work",
    });
    vi.mocked(useQuietThreadShells).mockReturnValue([dev1Thread]);
    const threadRef = scopeThreadRef(dev1, dev1Thread.id);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    const dev1ProjectRef = scopeProjectRef(dev1, dev1Copy.id);
    const startThread = vi.fn().mockResolvedValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: dev1Thread,
      defaultProjectRef: dev1ProjectRef,
      defaultProjectFallbackReady: true,
      handleNewThread: startThread,
      routeDraftId: null,
      routeThreadRef: threadRef,
    });

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "New thread in acme/demo-repo" }));

    expect(startThread).toHaveBeenCalledExactlyOnceWith(dev1ProjectRef);
  });
});

// regression: #38623 unsent drafts are listed above threads but mod+1..9 skipped them
describe("sidebar numbered jumps", () => {
  it("numbers the unsent draft at the top before the threads below it", async () => {
    const initial = useComposerDraftStore.getState();
    using stack = new DisposableStack();
    stack.defer(() => useComposerDraftStore.setState(initial, true));
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const web = project("web");
    vi.mocked(useProjects).mockReturnValue([web]);
    const thread = threadShell(web.id, 0);
    vi.mocked(useQuietThreadShells).mockReturnValue([thread]);
    const threadRef = scopeThreadRef(thread.environmentId, thread.id);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: null,
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn(),
      routeDraftId: null,
      routeThreadRef: threadRef,
    });
    const draftId = DraftId.make("unsent-draft");
    initial.setProjectDraftThreadId(scopeProjectRef(web.environmentId, web.id), draftId, {
      threadId: ThreadId.make("unsent-draft-thread"),
      createdAt: "2026-01-02T00:00:00.000Z",
    });
    initial.setPrompt(draftId, "Unsent prompt");

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const draftRow = screen.getByTestId("sidebar-draft-row");
    await expect.element(draftRow).toBeInTheDocument();
    await expect.element(screen.getByText("Thread 0").first()).toBeInTheDocument();
    await userEvent.keyboard("{Control>}");
    await expect.element(screen.getByText("Ctrl+1")).toBeVisible();
    await expect.element(draftRow.getByText("Ctrl+1")).toBeVisible();
    await expect.element(screen.getByText("Ctrl+2")).toBeVisible();
    await userEvent.keyboard("{/Control}");

    // Previous thread from the open thread steps up to the draft above it.
    await userEvent.keyboard("{Control>}{Shift>}{BracketLeft}{/Shift}{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe(`/draft/${draftId}`),
    );
    await userEvent.keyboard("{Control>}2{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).not.toBe(`/draft/${draftId}`),
    );
    await userEvent.keyboard("{Control>}1{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe(`/draft/${draftId}`),
    );
  });
});

function threadShell(projectId: ProjectId, index: number): EnvironmentThreadShell {
  return makeThreadFixture({
    environmentId: EnvironmentId.make("local"),
    id: ThreadId.make(`thread-${index}`),
    projectId,
    title: `Thread ${index}`,
  });
}

describe("sidebar render isolation", () => {
  // regression: #33100 Cmd+J re-rendered every sidebar row, which took hundreds of ms with many threads
  it("does not re-render thread rows when a quick Mod shortcut opens and focuses the terminal", async () => {
    using stack = new DisposableStack();
    const activeProject = project("active");
    const threads = Array.from({ length: 5 }, (_, index) => threadShell(activeProject.id, index));
    const routeThreadRef: ScopedThreadRef = {
      environmentId: activeProject.environmentId,
      threadId: threads[0]!.id,
    };
    threads.unshift(threadShell(activeProject.id, 100));
    // A real wall-clock minute tick mid-test re-renders every row and reads as a leak.
    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: routeThreadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef,
    });
    const terminal = document.createElement("div");
    terminal.dataset.terminalOwner = "drawer";
    const terminalInput = document.createElement("textarea");
    terminal.append(terminalInput);
    document.body.append(terminal);
    stack.defer(() => terminal.remove());
    stack.defer(() => useTerminalUiStateStore.getState().setTerminalOpen(routeThreadRef, false));
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await expect.element(screen.getByText("Thread 4").first()).toBeInTheDocument();
    const rowRenders = () => vi.mocked(SortableThreadRow).mock.calls.length;

    using _timers = fakeTimers();
    const modifier = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    const beforeShortcut = rowRenders();
    await userEvent.keyboard(`{${modifier}>}`);
    await act(() => useTerminalUiStateStore.getState().setTerminalOpen(routeThreadRef, true));
    await act(() => terminalInput.focus());
    await userEvent.keyboard(`{/${modifier}}`);
    await act(() => terminalInput.blur());
    expect(
      rowRenders() - beforeShortcut,
      "thread rows re-rendered while opening the terminal with a quick Mod shortcut",
    ).toBe(0);

    const jumpLabelsSince = (start: number) =>
      vi
        .mocked(SortableThreadRow)
        .mock.calls.slice(start)
        .map(([props]) => props.jumpLabel)
        .filter((label) => label !== null);
    const beforeHold = rowRenders();
    await userEvent.keyboard(`{${modifier}>}`);
    await act(() => vi.advanceTimersByTime(THREAD_JUMP_HINT_SHOW_DELAY_MS));
    expect(jumpLabelsSince(beforeHold), "holding Mod showed no jump hints").toHaveLength(2);
    const beforeRelease = rowRenders();
    await userEvent.keyboard(`{/${modifier}}`);
    expect(rowRenders()).toBeGreaterThan(beforeRelease);
    expect(jumpLabelsSince(beforeRelease)).toEqual([]);
  });
});

describe("sidebar thread rename", () => {
  // regression: #35151 an untouched rename wrote back the title it opened with over a newer one
  it.each(["{Enter}", "{Tab}"])(
    "ending an untouched rename with %s keeps a title that arrived while it was open",
    async (finish) => {
      const activeProject = project("active");
      const routeThreadRef: ScopedThreadRef = {
        environmentId: activeProject.environmentId,
        threadId: ThreadId.make("thread-0"),
      };
      const shellTitled = (title: string) => ({ ...threadShell(activeProject.id, 0), title });
      const updateMetadata = vi.fn().mockResolvedValue({ _tag: "Success" });
      vi.mocked(useOrchestrationCommand).mockReturnValue(updateMetadata);
      vi.mocked(readEnvironmentScope).mockReturnValue(true);
      vi.mocked(useEnvironmentScope).mockReturnValue(true);
      vi.mocked(useProjects).mockReturnValue([activeProject]);
      vi.mocked(useQuietThreadShells).mockReturnValue([shellTitled("Fix the login redirect")]);
      vi.mocked(useThreadRouteTarget).mockReturnValue({
        kind: "server",
        threadRef: routeThreadRef,
      });
      vi.mocked(useHandleNewThread).mockReturnValue({
        activeDraftThread: null,
        activeThread: null,
        defaultProjectRef: {
          environmentId: activeProject.environmentId,
          projectId: activeProject.id,
        },
        defaultProjectFallbackReady: true,
        handleNewThread: vi.fn().mockResolvedValue(null),
        routeDraftId: null,
        routeThreadRef,
      });
      const tree = () => (
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      );
      await using screen = await render(tree());
      await userEvent.dblClick(screen.getByText("Fix the login redirect").first());
      const input = screen.getByRole("textbox", { name: "Thread title" });
      await expect.element(input).toHaveValue("Fix the login redirect");

      vi.mocked(useQuietThreadShells).mockReturnValue([shellTitled("Generated title")]);
      await screen.rerender(tree());
      await userEvent.keyboard(finish);

      await expect.element(input).not.toBeInTheDocument();
      expect(updateMetadata).not.toHaveBeenCalled();
    },
  );
});

describe("sidebar thread click", () => {
  // regression: #40715 macOS counts quick clicks on different rows, so the next row got detail 2 and was ignored
  it("opens another thread when the click arrives with a double-click count", async () => {
    const activeProject = project("active");
    const threads = [threadShell(activeProject.id, 0), threadShell(activeProject.id, 1)];
    const routeThreadRef: ScopedThreadRef = {
      environmentId: activeProject.environmentId,
      threadId: threads[0]!.id,
    };
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: routeThreadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef,
    });
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
      { router: "/local/thread-0" },
    );
    const navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);

    const openRow = screen.getByText("Thread 0").first().element();
    await act(() => {
      openRow.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, detail: 2 }),
      );
    });
    expect(navigate).not.toHaveBeenCalled();

    const row = screen.getByText("Thread 1").first().element();
    await act(() => {
      row.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 2 }));
    });

    expect(navigate).toHaveBeenCalledWith(
      expect.objectContaining({ params: expect.objectContaining({ threadId: "thread-1" }) }),
    );
  });
});

describe("sidebar thread menu", () => {
  it("tells the menu whether the keyboard opened it", async () => {
    const activeProject = project("active");
    const thread = threadShell(activeProject.id, 0);
    const threadRef = { environmentId: activeProject.environmentId, threadId: thread.id };
    const show = vi.fn().mockResolvedValue(null);
    vi.mocked(readLocalApi).mockReturnValue({ contextMenu: { show } } as unknown as LocalApi);
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([thread]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: threadRef,
    });
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const row = screen.getByText("Thread 0").first();
    await expect.element(row).toBeInTheDocument();
    row.element().closest<HTMLElement>("[data-sidebar-row]")!.focus();
    await userEvent.keyboard("{Shift>}{F10}{/Shift}");
    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(1));
    expect(show.mock.lastCall?.[2]).toBe("keyboard");
    await userEvent.click(row, { button: "right" });
    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(2));
    expect(show.mock.lastCall?.[2]).toBe("mouse");
  });

  it("offers eligible target projects in Move to project and dispatches the selected move", async () => {
    using stack = new DisposableStack();
    const environmentId = EnvironmentId.make("local");
    const alpha: Project = {
      ...project("alpha"),
      title: "Alpha",
      workspaceRoot: "/work/alpha",
    };
    const beta: Project = {
      ...project("beta"),
      title: "Shared",
      workspaceRoot: "/work/repo-one/Shared",
    };
    const betaDup: Project = {
      ...project("beta-dup"),
      title: "Shared",
      workspaceRoot: "/work/repo-two/Shared",
    };
    const archived: Project = {
      ...project("archived"),
      title: "Archived",
      archivedAt: "2026-01-01T00:00:00.000Z",
    };
    const scratch: Project = {
      ...project("scratch"),
      title: "ZeroCode",
      workspaceRoot: "/scratch",
    };
    const thread = threadShell(alpha.id, 0);
    const threadRef = { environmentId, threadId: thread.id };

    const previousReadShell = vi.mocked(readThreadShell).getMockImplementation();
    const previousReadScope = vi.mocked(readEnvironmentScope).getMockImplementation();
    const previousUseScope = vi.mocked(useEnvironmentScope).getMockImplementation();
    const writableServerConfigsAtom = environmentServerConfigsAtom as unknown as Atom.Writable<
      ReadonlyMap<EnvironmentId, EnvironmentServerConfig>
    >;
    const previousConfigs = appAtomRegistry.get(writableServerConfigsAtom);
    const serverConfigs = new Map([
      [
        environmentId,
        {
          environment: { capabilities: { threadMoveProject: true } },
          scratchWorkspaceRoot: "/scratch",
          shellThreadFamilies: false,
        } as unknown as EnvironmentServerConfig,
      ],
    ]);
    const actualUseAtomCommand = await vi.importActual<typeof import("../state/use-atom-command")>(
      "../state/use-atom-command",
    );
    const moveThreadSpy = vi.fn().mockResolvedValue({
      _tag: "Success",
      value: { projectId: beta.id, movedFilesCount: 2 },
    });

    vi.mocked(useProjects).mockReturnValue([alpha, beta, betaDup, archived, scratch]);
    vi.mocked(useQuietThreadShells).mockReturnValue([thread]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: { environmentId, projectId: alpha.id },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: threadRef,
    });
    vi.mocked(readThreadShell).mockReturnValue(thread);
    vi.mocked(readEnvironmentScope).mockReturnValue(true);
    vi.mocked(useEnvironmentScope).mockReturnValue(true);
    vi.mocked(useServerConfigs).mockReturnValue(serverConfigs);
    appAtomRegistry.set(writableServerConfigsAtom, serverConfigs);
    vi.mocked(useAtomCommand).mockImplementation(((command: unknown, options?: unknown) => {
      if (command === projectEnvironment.moveThread) {
        return moveThreadSpy as never;
      }
      return actualUseAtomCommand.useAtomCommand(command as never, options as never) as never;
    }) as never);
    stack.defer(() => {
      vi.mocked(useAtomCommand).mockImplementation(actualUseAtomCommand.useAtomCommand);
      appAtomRegistry.set(writableServerConfigsAtom, previousConfigs);
      if (previousReadShell) vi.mocked(readThreadShell).mockImplementation(previousReadShell);
      if (previousReadScope) vi.mocked(readEnvironmentScope).mockImplementation(previousReadScope);
      if (previousUseScope) vi.mocked(useEnvironmentScope).mockImplementation(previousUseScope);
    });

    const show = vi.fn().mockResolvedValueOnce(`move-to-project:${beta.id}`);
    vi.mocked(readLocalApi).mockReturnValue({ contextMenu: { show } } as unknown as LocalApi);

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const row = screen.getByText("Thread 0").first();
    await expect.element(row).toBeInTheDocument();
    await userEvent.click(row, { button: "right" });

    await vi.waitFor(() => expect(moveThreadSpy).toHaveBeenCalledTimes(1));
    const items = show.mock.calls[0]?.[0] as ReadonlyArray<ContextMenuItem<string>>;
    const moveMenu = items.find((item) => item.id === "move-to-project");
    expect(
      moveMenu?.children?.map((child) => ({
        id: child.id,
        detail: child.detail,
        icon: child.icon,
        separatorBefore: child.separatorBefore,
      })),
    ).toEqual([
      {
        id: `move-to-project:${beta.id}`,
        detail: "repo-one/Shared",
        icon: "folder",
        separatorBefore: undefined,
      },
      {
        id: `move-to-project:${betaDup.id}`,
        detail: "repo-two/Shared",
        icon: "folder",
        separatorBefore: undefined,
      },
      {
        id: `move-to-project:${scratch.id}`,
        detail: "No project",
        icon: "message-square-dashed",
        separatorBefore: true,
      },
    ]);
    expect(moveThreadSpy).toHaveBeenCalledWith({
      environmentId,
      input: { threadId: thread.id, projectId: beta.id },
    });
  });

  it("renders nested managed projects under a thread row, detaches them, and opens Manage projects from trigger and context menu", async () => {
    using stack = new DisposableStack();
    const environmentId = EnvironmentId.make("local");
    const alpha = { ...project("alpha"), title: "Alpha" };
    const beta = { ...project("beta"), title: "Beta" };
    const gamma = { ...project("gamma"), title: "Gamma" };
    const thread = makeThreadFixture({
      environmentId,
      id: ThreadId.make("super-thread"),
      projectId: alpha.id,
      title: "Cross-repo feature",
      managedProjectIds: [beta.id, gamma.id],
    });
    const threadRef = { environmentId, threadId: thread.id };

    const previousReadShell = vi.mocked(readThreadShell).getMockImplementation();
    const previousReadScope = vi.mocked(readEnvironmentScope).getMockImplementation();
    const previousUseScope = vi.mocked(useEnvironmentScope).getMockImplementation();
    const writableServerConfigsAtom = environmentServerConfigsAtom as unknown as Atom.Writable<
      ReadonlyMap<EnvironmentId, EnvironmentServerConfig>
    >;
    const previousConfigs = appAtomRegistry.get(writableServerConfigsAtom);
    const serverConfigs = new Map([
      [
        environmentId,
        {
          environment: { capabilities: {} },
          scratchWorkspaceRoot: null,
          shellThreadFamilies: false,
        } as unknown as EnvironmentServerConfig,
      ],
    ]);
    const actualUseOrchestrationCommand = await vi.importActual<
      typeof import("../state/use-orchestration-command")
    >("../state/use-orchestration-command");
    const setManagedProjectsSpy = vi.fn().mockResolvedValue({ _tag: "Success", value: undefined });

    vi.mocked(useProjects).mockReturnValue([alpha, beta, gamma]);
    vi.mocked(useQuietThreadShells).mockReturnValue([thread]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: { environmentId, projectId: alpha.id },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: threadRef,
    });
    vi.mocked(readThreadShell).mockReturnValue(thread);
    vi.mocked(readEnvironmentScope).mockReturnValue(true);
    vi.mocked(useEnvironmentScope).mockReturnValue(true);
    vi.mocked(useServerConfigs).mockReturnValue(serverConfigs);
    appAtomRegistry.set(writableServerConfigsAtom, serverConfigs);
    vi.mocked(openManageProjectsDialog).mockClear();
    vi.mocked(useOrchestrationCommand).mockImplementation(((
      command: unknown,
      options?: unknown,
      permitted?: unknown,
    ) => {
      if (command === threadEnvironment.setManagedProjects) {
        return setManagedProjectsSpy as never;
      }
      return actualUseOrchestrationCommand.useOrchestrationCommand(
        command as never,
        options as never,
        permitted as never,
      ) as never;
    }) as never);
    stack.defer(() => {
      vi.mocked(useOrchestrationCommand).mockImplementation(
        actualUseOrchestrationCommand.useOrchestrationCommand,
      );
      appAtomRegistry.set(writableServerConfigsAtom, previousConfigs);
      if (previousReadShell) vi.mocked(readThreadShell).mockImplementation(previousReadShell);
      if (previousReadScope) vi.mocked(readEnvironmentScope).mockImplementation(previousReadScope);
      if (previousUseScope) vi.mocked(useEnvironmentScope).mockImplementation(previousUseScope);
    });

    const show = vi.fn().mockResolvedValueOnce("manage-projects");
    vi.mocked(readLocalApi).mockReturnValue({ contextMenu: { show } } as unknown as LocalApi);

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    const managedList = screen.getByTestId("sidebar-managed-projects");
    await expect.element(managedList).toBeVisible();
    expect(managedList.element().closest("[data-thread-item]")).not.toBeNull();
    await expect.element(screen.getByText("Beta")).toBeVisible();
    await expect.element(screen.getByText("Gamma")).toBeVisible();

    await screen.getByRole("button", { name: "Remove Beta from thread" }).click();
    await vi.waitFor(() =>
      expect(setManagedProjectsSpy).toHaveBeenCalledExactlyOnceWith({
        environmentId,
        input: { threadId: thread.id, managedProjectIds: [gamma.id] },
      }),
    );

    await screen.getByTestId("sidebar-manage-projects-trigger").click();
    expect(openManageProjectsDialog).toHaveBeenCalledTimes(1);
    expect(openManageProjectsDialog).toHaveBeenLastCalledWith(threadRef);

    await userEvent.click(screen.getByText("Cross-repo feature").first(), { button: "right" });
    await vi.waitFor(() => expect(openManageProjectsDialog).toHaveBeenCalledTimes(2));
    const items = show.mock.calls[0]?.[0] as ReadonlyArray<ContextMenuItem<string>>;
    expect(items.find((item) => item.id === "manage-projects")).toMatchObject({
      id: "manage-projects",
      label: "Manage projects…",
      icon: "layers",
    });
    expect(items.find((item) => item.id === "toggle-super-project-projects")).toMatchObject({
      id: "toggle-super-project-projects",
      label: "Hide projects",
      icon: "folder-tree",
    });

    // Clicking the Super Project toggle hides and re-expands the nested project list.
    const toggle = screen.getByTestId("sidebar-super-project-toggle");
    await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
    await toggle.click();
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    await expect.element(screen.getByTestId("sidebar-managed-projects")).not.toBeInTheDocument();
    expect(useUiStateStore.getState().collapsedSuperProjectThreadKeys).toContain(
      `${environmentId}:${thread.id}`,
    );

    await toggle.click();
    await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
    await expect.element(screen.getByTestId("sidebar-managed-projects")).toBeVisible();
    expect(useUiStateStore.getState().collapsedSuperProjectThreadKeys).not.toContain(
      `${environmentId}:${thread.id}`,
    );
  });
});

describe("sidebar settled pagination", () => {
  it("keeps the viewport in place when showing more settled threads", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    const focusController = createWorkspaceFocusController(document);
    stack.defer(() => focusController.dispose());
    let loading = false;
    const originalShelf = vi.mocked(shelfHooks.useOlderSettledShelf).getMockImplementation()!;
    using _shelf = vi.spyOn(shelfHooks, "useOlderSettledShelf").mockImplementation((input) => ({
      ...originalShelf(input),
      loading,
      retry: () => {
        loading = true;
      },
    }));
    const activeProject = project("active");
    const threads = Array.from({ length: 70 }, (_, index) =>
      makeThreadFixture({
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
        id: ThreadId.make(`settled-${index}`),
        title: `Settled thread ${index}`,
        settledOverride: "settled",
        settledAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    threads.unshift(threadShell(activeProject.id, 100));
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: { environmentId: activeProject.environmentId, threadId: threads[0]!.id },
    });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: { environmentId: activeProject.environmentId, threadId: threads[0]!.id },
    });
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          activeProject.environmentId,
          {
            scratchWorkspaceRoot: null,
            shellThreadFamilies: false,
          } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    await using screen = await render(
      <SidebarProvider
        {...workspaceAreaProps("sidebar", 0, "Threads")}
        style={{ height: 400, minHeight: 400 }}
      >
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const shelf = screen.container.querySelector<HTMLElement>(
      '[data-sidebar-row="shelf:settled"]',
    )!;
    if (shelf.getAttribute("aria-expanded") === "false") await act(() => shelf.click());
    const more = screen.getByRole("button", { name: "Show 25 more", exact: true });
    await expect.element(more).toBeInTheDocument();
    const moreButton = more.element() as HTMLButtonElement;
    const viewport = moreButton.closest<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
    viewport.style.height = "300px";
    viewport.style.maxHeight = "300px";
    moreButton.scrollIntoView({ block: "nearest" });
    const before = viewport.scrollTop;
    expect(before).toBeGreaterThan(0);
    moreButton.focus({ preventScroll: true });
    await act(() => moreButton.click());
    await expect
      .element(screen.getByRole("button", { name: "Loading", exact: true }))
      .toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "Loading", exact: true }))
      .toHaveFocus();
    expect(viewport.scrollTop).toBe(before);
    const loadedRows = screen.container.querySelectorAll("[data-thread-item]").length;
    await act(() => moreButton.click());
    expect(screen.container.querySelectorAll("[data-thread-item]")).toHaveLength(loadedRows);
  });
});

function superProjectPointerEvent(type: string, x: number, y: number): PointerEvent {
  return new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    pointerId: 1,
    isPrimary: true,
    button: 0,
    buttons: type === "pointerup" ? 0 : 1,
    clientX: x,
    clientY: y,
  });
}

function elementCenter(element: Element): { x: number; y: number } {
  const rect = element.getBoundingClientRect();
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
}

async function dragElementToPoint(
  source: Element,
  targetPoint: { x: number; y: number },
  onBeforeDrop?: () => void,
) {
  const start = elementCenter(source);
  const deltaX = targetPoint.x - start.x;
  const deltaY = targetPoint.y - start.y;
  const stepX = Math.abs(deltaX) >= Math.abs(deltaY) ? Math.sign(deltaX || 1) * 10 : 0;
  const stepY = Math.abs(deltaY) > Math.abs(deltaX) ? Math.sign(deltaY || 1) * 10 : 0;
  await act(() => {
    source.dispatchEvent(superProjectPointerEvent("pointerdown", start.x, start.y));
    document.dispatchEvent(
      superProjectPointerEvent("pointermove", start.x + stepX, start.y + stepY),
    );
    document.dispatchEvent(superProjectPointerEvent("pointermove", targetPoint.x, targetPoint.y));
  });
  onBeforeDrop?.();
  await act(() => {
    document.dispatchEvent(superProjectPointerEvent("pointerup", targetPoint.x, targetPoint.y));
  });
}

async function setupSuperProjectSidebarHarness(
  stack: DisposableStack,
  options: {
    readonly projects: readonly Project[];
    readonly threads: readonly EnvironmentThreadShell[];
    readonly boringSidebarEnabled?: boolean;
    readonly threadMoveProject?: boolean;
  },
) {
  const environmentId = EnvironmentId.make("local");
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  stack.defer(() => style.remove());

  const previousSettings = getClientSettings();
  stack.defer(() => __setClientSettingsForTests(previousSettings));
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    boringSidebarEnabled: options.boringSidebarEnabled ?? false,
  });

  const previousReadShell = vi.mocked(readThreadShell).getMockImplementation();
  const previousReadScope = vi.mocked(readEnvironmentScope).getMockImplementation();
  const previousUseScope = vi.mocked(useEnvironmentScope).getMockImplementation();
  const writableServerConfigsAtom = environmentServerConfigsAtom as unknown as Atom.Writable<
    ReadonlyMap<EnvironmentId, EnvironmentServerConfig>
  >;
  const previousConfigs = appAtomRegistry.get(writableServerConfigsAtom);
  const serverConfigs = new Map([
    [
      environmentId,
      {
        environment: {
          capabilities: {
            threadMoveProject: options.threadMoveProject ?? false,
          },
        },
        scratchWorkspaceRoot: null,
        shellThreadFamilies: false,
      } as unknown as EnvironmentServerConfig,
    ],
  ]);

  const actualUseOrchestrationCommand = await vi.importActual<
    typeof import("../state/use-orchestration-command")
  >("../state/use-orchestration-command");
  const createThreadSpy = vi.fn().mockResolvedValue({ _tag: "Success", value: undefined });
  const setManagedProjectsSpy = vi.fn().mockResolvedValue({ _tag: "Success", value: undefined });

  const firstThread = options.threads[0]!;
  const routeRef = scopeThreadRef(firstThread.environmentId, firstThread.id);
  const threadById = new Map(options.threads.map((thread) => [thread.id, thread] as const));

  vi.mocked(useProjects).mockReturnValue([...options.projects]);
  vi.mocked(useQuietThreadShells).mockReturnValue([...options.threads]);
  vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: routeRef });
  vi.mocked(useHandleNewThread).mockReturnValue({
    activeDraftThread: null,
    activeThread: null,
    defaultProjectRef: {
      environmentId,
      projectId: options.projects[0]!.id,
    },
    defaultProjectFallbackReady: true,
    handleNewThread: vi.fn().mockResolvedValue(null),
    routeDraftId: null,
    routeThreadRef: routeRef,
  });
  vi.mocked(readThreadShell).mockImplementation((ref) => threadById.get(ref.threadId) ?? null);
  vi.mocked(readEnvironmentScope).mockReturnValue(true);
  vi.mocked(useEnvironmentScope).mockReturnValue(true);
  vi.mocked(useServerConfigs).mockReturnValue(serverConfigs);
  appAtomRegistry.set(writableServerConfigsAtom, serverConfigs);
  vi.mocked(openSuperProjectDissolveDialog).mockClear();
  vi.mocked(useOrchestrationCommand).mockImplementation(((
    command: unknown,
    commandOptions?: unknown,
    permitted?: unknown,
  ) => {
    if (command === threadEnvironment.create) {
      return createThreadSpy as never;
    }
    if (command === threadEnvironment.setManagedProjects) {
      return setManagedProjectsSpy as never;
    }
    return actualUseOrchestrationCommand.useOrchestrationCommand(
      command as never,
      commandOptions as never,
      permitted as never,
    ) as never;
  }) as never);

  stack.defer(() => {
    endSuperProjectDrag();
    vi.mocked(useOrchestrationCommand).mockImplementation(
      actualUseOrchestrationCommand.useOrchestrationCommand,
    );
    appAtomRegistry.set(writableServerConfigsAtom, previousConfigs);
    if (previousReadShell) vi.mocked(readThreadShell).mockImplementation(previousReadShell);
    if (previousReadScope) vi.mocked(readEnvironmentScope).mockImplementation(previousReadScope);
    if (previousUseScope) vi.mocked(useEnvironmentScope).mockImplementation(previousUseScope);
  });

  return { environmentId, createThreadSpy, setManagedProjectsSpy };
}

describe("sidebar super project drag and drop", () => {
  it("dragging project folder Alpha onto project folder Beta in boring sidebar creates a Super Project", async () => {
    using stack = new DisposableStack();
    const environmentId = EnvironmentId.make("local");
    const alpha = { ...project("alpha"), title: "Alpha" };
    const beta = { ...project("beta"), title: "Beta" };
    const threadAlpha = makeThreadFixture({
      environmentId,
      id: ThreadId.make("thread-alpha"),
      projectId: alpha.id,
      title: "Alpha work",
    });
    const threadBeta = makeThreadFixture({
      environmentId,
      id: ThreadId.make("thread-beta"),
      projectId: beta.id,
      title: "Beta work",
    });
    const { createThreadSpy } = await setupSuperProjectSidebarHarness(stack, {
      projects: [alpha, beta],
      threads: [threadAlpha, threadBeta],
      boringSidebarEnabled: true,
    });

    await using screen = await render(
      <SidebarProvider style={{ height: 600, minHeight: 600 }}>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    const alphaFolder = screen
      .getByTestId("sidebar-project-folder")
      .filter({ hasText: "Alpha" })
      .element();
    const betaFolder = screen
      .getByTestId("sidebar-project-folder")
      .filter({ hasText: "Beta" })
      .element();
    const alphaButton = alphaFolder.querySelector("button")!;
    const betaButton = betaFolder.querySelector("button")!;

    await dragElementToPoint(alphaButton, elementCenter(betaButton), () => {
      expect(betaFolder.getAttribute("data-super-project-drop-over")).toBe("merge");
    });

    await vi.waitFor(() => {
      expect(createThreadSpy).toHaveBeenCalledTimes(1);
    });
    expect(createThreadSpy).toHaveBeenCalledWith({
      environmentId,
      input: expect.objectContaining({
        projectId: beta.id,
        managedProjectIds: [alpha.id],
        title: "Beta + Alpha",
      }),
    });
  });

  it("dragging project folder Gamma onto a thread row attaches Gamma to that thread", async () => {
    using stack = new DisposableStack();
    const environmentId = EnvironmentId.make("local");
    const alpha = { ...project("alpha"), title: "Alpha" };
    const gamma = { ...project("gamma"), title: "Gamma" };
    const threadAlpha = makeThreadFixture({
      environmentId,
      id: ThreadId.make("thread-alpha"),
      projectId: alpha.id,
      title: "Alpha feature",
    });
    const threadGamma = makeThreadFixture({
      environmentId,
      id: ThreadId.make("thread-gamma"),
      projectId: gamma.id,
      title: "Gamma feature",
    });
    const { setManagedProjectsSpy } = await setupSuperProjectSidebarHarness(stack, {
      projects: [alpha, gamma],
      threads: [threadAlpha, threadGamma],
      boringSidebarEnabled: true,
    });

    await using screen = await render(
      <SidebarProvider style={{ height: 600, minHeight: 600 }}>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    const gammaButton = screen
      .getByTestId("sidebar-project-folder")
      .filter({ hasText: "Gamma" })
      .element()
      .querySelector("button")!;
    const alphaRow = screen
      .getByTestId("sidebar-row-folder")
      .filter({ hasText: "Alpha feature" })
      .element();

    await dragElementToPoint(gammaButton, elementCenter(alphaRow), () => {
      expect(alphaRow.closest("li")?.getAttribute("data-super-project-drop-over")).toBe("add");
    });

    await vi.waitFor(() => {
      expect(setManagedProjectsSpy).toHaveBeenCalledExactlyOnceWith({
        environmentId,
        input: { threadId: threadAlpha.id, managedProjectIds: [gamma.id] },
      });
    });
  });

  it("leaves other No project chats outside a scratch coordinator even with identical project names", async () => {
    using stack = new DisposableStack();
    const environmentId = EnvironmentId.make("local");
    const scratch = { ...project("scratch"), title: "Alpha", isScratch: true as const };
    const alpha = { ...project("alpha"), title: "Alpha" };
    const coordinator = makeThreadFixture({
      environmentId,
      id: ThreadId.make("coordinator"),
      projectId: scratch.id,
      title: "Coordinate Alpha",
      managedProjectIds: [alpha.id],
    });
    const other = makeThreadFixture({
      environmentId,
      id: ThreadId.make("unrelated"),
      projectId: scratch.id,
      title: "Unrelated conversation",
    });
    const { setManagedProjectsSpy } = await setupSuperProjectSidebarHarness(stack, {
      projects: [scratch, alpha],
      threads: [coordinator, other],
    });
    await using screen = await render(
      <SidebarProvider style={{ height: 600, minHeight: 600 }}>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    await expect.element(screen.getByText("Unrelated conversation", { exact: true })).toBeVisible();
    await expect
      .element(screen.getByTestId("sidebar-super-project-badge"))
      .toHaveTextContent("Super Project · 1 project");
    const member = screen.getByTestId("sidebar-managed-project-row");
    await expect.element(member).toHaveAttribute("data-managed-project-id", alpha.id);
    await expect.element(member.getByText("Primary", { exact: true })).toBeVisible();
    await userEvent.click(screen.getByRole("combobox", { name: "Projects" }));
    await expect
      .element(page.getByTestId("sidebar-scope-super-project-member"))
      .toHaveAttribute("data-managed-project-id", alpha.id);
    await userEvent.keyboard("{Escape}");
    const row = member.element();
    const rect = row.closest("li")!.getBoundingClientRect();
    await dragElementToPoint(row, { x: rect.right + 120, y: rect.bottom + 120 });
    await vi.waitFor(() => {
      expect(setManagedProjectsSpy).toHaveBeenCalledExactlyOnceWith({
        environmentId,
        input: { threadId: coordinator.id, managedProjectIds: [] },
      });
    });
    expect(openSuperProjectDissolveDialog).not.toHaveBeenCalled();
  });

  it("dragging a managed project outside a 3-project Super Project detaches it immediately without opening the dissolve dialog", async () => {
    using stack = new DisposableStack();
    const environmentId = EnvironmentId.make("local");
    const alpha = { ...project("alpha"), title: "Alpha" };
    const beta = { ...project("beta"), title: "Beta" };
    const gamma = { ...project("gamma"), title: "Gamma" };
    const superThread = makeThreadFixture({
      environmentId,
      id: ThreadId.make("super-three"),
      projectId: alpha.id,
      title: "Three-project Super Project",
      managedProjectIds: [beta.id, gamma.id],
    });
    const { setManagedProjectsSpy } = await setupSuperProjectSidebarHarness(stack, {
      projects: [alpha, beta, gamma],
      threads: [superThread],
    });

    await using screen = await render(
      <SidebarProvider style={{ height: 600, minHeight: 600 }}>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    const betaRow = screen.container.querySelector<HTMLElement>(
      `[data-testid="sidebar-managed-project-row"][data-managed-project-id="${beta.id}"]`,
    )!;
    const threadItem = betaRow.closest("li")!;
    const rect = threadItem.getBoundingClientRect();
    const outsidePoint = { x: rect.right + 120, y: rect.bottom + 120 };

    await dragElementToPoint(betaRow, outsidePoint, () => {
      expect(threadItem.getAttribute("data-super-project-detaching")).toBe("true");
    });

    await vi.waitFor(() => {
      expect(setManagedProjectsSpy).toHaveBeenCalledExactlyOnceWith({
        environmentId,
        input: { threadId: superThread.id, managedProjectIds: [gamma.id] },
      });
    });
    expect(openSuperProjectDissolveDialog).not.toHaveBeenCalled();
  });

  it("dragging a managed project outside a 2-project Super Project opens the dissolve dialog instead of mutating immediately", async () => {
    using stack = new DisposableStack();
    const environmentId = EnvironmentId.make("local");
    const alpha = { ...project("alpha"), title: "Alpha" };
    const beta = { ...project("beta"), title: "Beta" };
    const superThread = makeThreadFixture({
      environmentId,
      id: ThreadId.make("super-two"),
      projectId: alpha.id,
      title: "Two-project Super Project",
      managedProjectIds: [beta.id],
    });
    const threadRef = scopeThreadRef(environmentId, superThread.id);
    const { setManagedProjectsSpy } = await setupSuperProjectSidebarHarness(stack, {
      projects: [alpha, beta],
      threads: [superThread],
    });

    await using screen = await render(
      <SidebarProvider style={{ height: 600, minHeight: 600 }}>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    const betaRow = screen.container.querySelector<HTMLElement>(
      `[data-testid="sidebar-managed-project-row"][data-managed-project-id="${beta.id}"]`,
    )!;
    const threadItem = betaRow.closest("li")!;
    const rect = threadItem.getBoundingClientRect();
    const outsidePoint = { x: rect.right + 120, y: rect.bottom + 120 };

    await dragElementToPoint(betaRow, outsidePoint);

    expect(openSuperProjectDissolveDialog).toHaveBeenCalledExactlyOnceWith({
      threadRef,
      removedProjectIds: [beta.id],
      remainingProjectId: alpha.id,
      removingPrimary: false,
      initialStep: "keep-or-delete",
      onRemoved: undefined,
    });
    expect(setManagedProjectsSpy).not.toHaveBeenCalled();
  });

  it("renders a kept 1-project Super Project with its primary project and Delete Super Project trigger", async () => {
    using stack = new DisposableStack();
    const environmentId = EnvironmentId.make("local");
    const alpha = { ...project("alpha"), title: "Alpha" };
    const keptThread = makeThreadFixture({
      environmentId,
      id: ThreadId.make("kept-super"),
      projectId: alpha.id,
      title: "Kept Super Project",
      managedProjectIds: [],
    });
    const threadRef = scopeThreadRef(environmentId, keptThread.id);
    const threadKey = scopedThreadKey(threadRef);
    useUiStateStore.getState().markSuperProjectKept(threadKey);
    stack.defer(() => {
      useUiStateStore.getState().unmarkSuperProjectKept(threadKey);
    });

    await setupSuperProjectSidebarHarness(stack, {
      projects: [alpha],
      threads: [keptThread],
    });

    await using screen = await render(
      <SidebarProvider style={{ height: 600, minHeight: 600 }}>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    const managedList = screen.getByTestId("sidebar-managed-projects");
    await expect.element(managedList).toBeVisible();
    const primaryRow = screen.container.querySelector<HTMLElement>(
      `[data-testid="sidebar-managed-project-row"][data-managed-project-id="${alpha.id}"][data-super-project-member="primary"]`,
    );
    expect(primaryRow).not.toBeNull();
    expect(primaryRow?.textContent).toContain("Alpha");
    expect(primaryRow?.textContent).toContain("Primary");

    const deleteTrigger = screen.getByTestId("sidebar-delete-super-project-trigger");
    await expect.element(deleteTrigger).toBeVisible();
    await deleteTrigger.click();

    expect(openSuperProjectDissolveDialog).toHaveBeenCalledExactlyOnceWith({
      threadRef,
      removedProjectIds: [],
      remainingProjectId: alpha.id,
      removingPrimary: false,
      initialStep: "delete-disposition",
    });
  });

  it("dragging a thread card project handle onto another thread merges them into a Super Project", async () => {
    using stack = new DisposableStack();
    const environmentId = EnvironmentId.make("local");
    const alpha = { ...project("alpha"), title: "Alpha" };
    const beta = { ...project("beta"), title: "Beta" };
    const threadAlpha = makeThreadFixture({
      environmentId,
      id: ThreadId.make("card-alpha"),
      projectId: alpha.id,
      title: "Alpha card thread",
    });
    const threadBeta = makeThreadFixture({
      environmentId,
      id: ThreadId.make("card-beta"),
      projectId: beta.id,
      title: "Beta card thread",
    });
    const { setManagedProjectsSpy } = await setupSuperProjectSidebarHarness(stack, {
      projects: [alpha, beta],
      threads: [threadAlpha, threadBeta],
    });

    await using screen = await render(
      <SidebarProvider style={{ height: 600, minHeight: 600 }}>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    const alphaCard = screen
      .getByTestId("sidebar-row-card")
      .filter({ hasText: "Alpha card thread" })
      .element();
    const betaCard = screen
      .getByTestId("sidebar-row-card")
      .filter({ hasText: "Beta card thread" })
      .element();
    const alphaHandle = alphaCard.querySelector<HTMLElement>(
      '[data-testid="sidebar-thread-project-handle"]',
    )!;
    expect(alphaHandle).not.toBeNull();

    await dragElementToPoint(alphaHandle, elementCenter(betaCard), () => {
      expect(betaCard.closest("li")?.getAttribute("data-super-project-drop-over")).toBe("add");
    });

    await vi.waitFor(() => {
      expect(setManagedProjectsSpy).toHaveBeenCalledExactlyOnceWith({
        environmentId,
        input: { threadId: threadBeta.id, managedProjectIds: [alpha.id] },
      });
    });
  });

  it("elevates active Super Projects in boring sidebar without duplicate member folders, attaches dragged Gamma, and restores Beta when dissolved", async () => {
    using stack = new DisposableStack();
    const environmentId = EnvironmentId.make("local");
    const alpha = { ...project("alpha"), title: "Alpha" };
    const beta = { ...project("beta"), title: "Beta" };
    const gamma = { ...project("gamma"), title: "Gamma" };
    const superThread = makeThreadFixture({
      environmentId,
      id: ThreadId.make("super-boring"),
      projectId: alpha.id,
      title: "Alpha + Beta",
      managedProjectIds: [beta.id],
    });
    const betaThread = makeThreadFixture({
      environmentId,
      id: ThreadId.make("beta-home"),
      projectId: beta.id,
      title: "Beta home thread",
    });
    const gammaThread = makeThreadFixture({
      environmentId,
      id: ThreadId.make("gamma-home"),
      projectId: gamma.id,
      title: "Gamma home thread",
    });
    const { createThreadSpy, setManagedProjectsSpy } = await setupSuperProjectSidebarHarness(
      stack,
      {
        projects: [alpha, beta, gamma],
        threads: [superThread, betaThread, gammaThread],
        boringSidebarEnabled: true,
      },
    );

    const tree = () => (
      <SidebarProvider style={{ height: 600, minHeight: 600 }}>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>
    );
    await using screen = await render(tree());

    // Alpha and Beta are inside the active Super Project, so only Gamma has a standalone folder.
    const folders = [
      ...screen.container.querySelectorAll('[data-testid="sidebar-project-folder"]'),
    ];
    expect(folders).toHaveLength(1);
    expect(folders[0]?.textContent).toContain("Gamma");

    // Super Project is elevated to the top level with a Super Project badge (no duplicate primary project title).
    const superCard = screen
      .getByTestId("sidebar-row-card")
      .filter({ hasText: "Alpha + Beta" })
      .element();
    expect(
      superCard.querySelector('[data-testid="sidebar-super-project-badge"]')?.textContent,
    ).toContain("Super Project · 2 projects");

    const gammaButton = folders[0]!.querySelector("button")!;
    await dragElementToPoint(gammaButton, elementCenter(superCard), () => {
      expect(superCard.closest("li")?.getAttribute("data-super-project-drop-over")).toBe("add");
    });

    await vi.waitFor(() => {
      expect(setManagedProjectsSpy).toHaveBeenCalledExactlyOnceWith({
        environmentId,
        input: { threadId: superThread.id, managedProjectIds: [beta.id, gamma.id] },
      });
    });
    expect(createThreadSpy).not.toHaveBeenCalled();

    // Dissolving the Super Project immediately restores Beta as a standalone folder.
    const dissolvedThread = { ...superThread, managedProjectIds: [] };
    vi.mocked(useQuietThreadShells).mockReturnValue([dissolvedThread, betaThread, gammaThread]);
    await screen.rerender(tree());
    await vi.waitFor(() => {
      const folderNames = [
        ...screen.container.querySelectorAll('[data-testid="sidebar-project-folder"]'),
      ].map((el) => el.textContent ?? "");
      expect(folderNames.some((text) => text.includes("Beta"))).toBe(true);
    });
  });

  it("dismisses Projects dropdown on drag activation, avoids duplicate member projects, and drops Gamma onto a Super Project underneath", async () => {
    using stack = new DisposableStack();
    const environmentId = EnvironmentId.make("local");
    const alpha = { ...project("alpha"), title: "Alpha" };
    const beta = { ...project("beta"), title: "Beta" };
    const gamma = { ...project("gamma"), title: "Gamma" };
    const superThread = makeThreadFixture({
      environmentId,
      id: ThreadId.make("super-dropdown"),
      projectId: alpha.id,
      title: "Alpha + Beta",
      managedProjectIds: [beta.id],
    });
    const { setManagedProjectsSpy } = await setupSuperProjectSidebarHarness(stack, {
      projects: [alpha, beta, gamma],
      threads: [superThread],
    });

    await using screen = await render(
      <SidebarProvider style={{ height: 600, minHeight: 600 }}>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    await userEvent.click(screen.getByRole("combobox", { name: "Projects" }));
    await expect.element(page.getByTestId("sidebar-scope-super-project")).toBeVisible();

    // Alpha and Beta appear indented under the Super Project and NOT duplicated in the standalone list.
    const groupedMembers = [
      ...document.querySelectorAll('[data-testid="sidebar-scope-super-project-member"]'),
    ];
    expect(groupedMembers.map((el) => el.getAttribute("data-managed-project-id"))).toEqual([
      alpha.id,
      beta.id,
    ]);
    const standaloneProjects = [
      ...document.querySelectorAll('[data-testid="sidebar-scope-project"]'),
    ];
    expect(standaloneProjects).toHaveLength(1);
    expect(standaloneProjects[0]?.textContent).toContain("Gamma");

    const superCard = screen
      .getByTestId("sidebar-row-card")
      .filter({ hasText: "Alpha + Beta" })
      .element();
    const gammaItem = standaloneProjects[0]!;

    await dragElementToPoint(gammaItem, elementCenter(superCard), () => {
      expect(superCard.closest("li")?.getAttribute("data-super-project-drop-over")).toBe("add");
    });

    await vi.waitFor(() => {
      expect(document.querySelector('[data-slot="combobox-popup"]')).toBeNull();
      expect(setManagedProjectsSpy).toHaveBeenCalledExactlyOnceWith({
        environmentId,
        input: { threadId: superThread.id, managedProjectIds: [beta.id, gamma.id] },
      });
    });
  });

  it("attaches a project via inline + Add project quick-picker and Boring Sidebar folder Add to Super Project context menu", async () => {
    using stack = new DisposableStack();
    const environmentId = EnvironmentId.make("local");
    const alpha = { ...project("alpha"), title: "Alpha" };
    const beta = { ...project("beta"), title: "Beta" };
    const gamma = { ...project("gamma"), title: "Gamma" };
    const superThread = makeThreadFixture({
      environmentId,
      id: ThreadId.make("super-quick-add"),
      projectId: alpha.id,
      title: "Alpha + Beta",
      managedProjectIds: [beta.id],
    });
    const gammaThread = makeThreadFixture({
      environmentId,
      id: ThreadId.make("gamma-thread"),
      projectId: gamma.id,
      title: "Gamma task",
    });
    const { setManagedProjectsSpy } = await setupSuperProjectSidebarHarness(stack, {
      projects: [alpha, beta, gamma],
      threads: [superThread, gammaThread],
      boringSidebarEnabled: true,
    });

    const superKey = scopedThreadKey(scopeThreadRef(environmentId, superThread.id));
    const show = vi.fn().mockResolvedValueOnce(`attach-super-project:${superKey}`);
    vi.mocked(readLocalApi).mockReturnValue({ contextMenu: { show } } as unknown as LocalApi);

    await using screen = await render(
      <SidebarProvider style={{ height: 600, minHeight: 600 }}>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    // 1) Inline + Add project quick-picker attaches Gamma in 1 click without a Save button.
    await screen.getByTestId("sidebar-add-managed-project-trigger").click();
    await expect.element(page.getByTestId("sidebar-add-managed-project-popover")).toBeVisible();
    await page
      .getByTestId("sidebar-add-managed-project-option")
      .filter({ hasText: "Gamma" })
      .click();

    await vi.waitFor(() => {
      expect(setManagedProjectsSpy).toHaveBeenCalledTimes(1);
    });
    expect(setManagedProjectsSpy).toHaveBeenLastCalledWith({
      environmentId,
      input: { threadId: superThread.id, managedProjectIds: [beta.id, gamma.id] },
    });

    // 2) Right-clicking Gamma's folder offers "Add to Super Project" listing Alpha + Beta + "New Super Project…".
    const gammaFolder = screen.getByTestId("sidebar-project-folder").filter({ hasText: "Gamma" });
    await userEvent.click(gammaFolder, { button: "right" });

    await vi.waitFor(() => {
      expect(setManagedProjectsSpy).toHaveBeenCalledTimes(2);
    });
    const menuItems = show.mock.calls[0]?.[0] as ReadonlyArray<ContextMenuItem<string>>;
    const addSubmenu = menuItems.find((item) => item.id === "add-to-super-project");
    expect(addSubmenu?.children?.map((child) => child.label)).toEqual([
      "Alpha + Beta",
      "New Super Project…",
    ]);
  });

  it("expands a child project's own chats on click, opens nested chats, keeps header click opening the Super Project, and opens child context menu on right-click", async () => {
    using stack = new DisposableStack();
    const environmentId = EnvironmentId.make("local");
    const alpha = { ...project("alpha"), title: "Alpha" };
    const beta = { ...project("beta"), title: "Beta" };
    const superThread = makeThreadFixture({
      environmentId,
      id: ThreadId.make("super-expand"),
      projectId: alpha.id,
      title: "Alpha + Beta",
      managedProjectIds: [beta.id],
    });
    const betaOlder = makeThreadFixture({
      environmentId,
      id: ThreadId.make("beta-older"),
      projectId: beta.id,
      title: "Beta older chat",
      updatedAt: "2026-03-01T10:00:00.000Z",
    });
    const betaNewer = makeThreadFixture({
      environmentId,
      id: ThreadId.make("beta-newer"),
      projectId: beta.id,
      title: "Beta newer chat",
      updatedAt: "2026-03-02T10:00:00.000Z",
    });
    const delegated = makeThreadFixture({
      environmentId,
      id: ThreadId.make("beta-delegated"),
      projectId: beta.id,
      title: "Task listed under its parent",
    });
    vi.mocked(useDelegatedUnderParent).mockReturnValue(
      new Set([threadKey(scopeThreadRef(environmentId, delegated.id))]),
    );
    stack.defer(() => vi.mocked(useDelegatedUnderParent).mockReset());
    await setupSuperProjectSidebarHarness(stack, {
      projects: [alpha, beta],
      threads: [superThread, betaOlder, betaNewer, delegated],
    });

    const show = vi.fn().mockResolvedValueOnce(null);
    vi.mocked(readLocalApi).mockReturnValue({ contextMenu: { show } } as unknown as LocalApi);

    await using screen = await render(
      <SidebarProvider style={{ height: 600, minHeight: 600 }}>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
      { router: "/local/super-expand" },
    );
    const navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);

    const betaMemberButton = screen.container.querySelector<HTMLButtonElement>(
      `[data-testid="sidebar-managed-project-row"][data-managed-project-id="${beta.id}"] > button`,
    )!;
    await act(() => betaMemberButton.click());

    // Clicking Beta expands its nested chats rather than redirecting to the Super Project.
    expect(navigate).not.toHaveBeenCalled();
    const nestedRows = [
      ...screen.container.querySelectorAll<HTMLButtonElement>(
        '[data-testid="sidebar-managed-project-thread-row"]',
      ),
    ];
    expect(nestedRows.map((row) => row.textContent)).toEqual([
      expect.stringContaining("Beta newer chat"),
      expect.stringContaining("Beta older chat"),
    ]);

    // Clicking a nested chat navigates to that child project's chat.
    await act(() => nestedRows[1]!.click());
    expect(navigate).toHaveBeenCalledWith(
      expect.objectContaining({ params: expect.objectContaining({ threadId: betaOlder.id }) }),
    );

    // Clicking the Super Project header opens the Super Project's own conversation.
    navigate.mockClear();
    const superHeader = screen
      .getByTestId("sidebar-row-card")
      .filter({ hasText: "Alpha + Beta" })
      .element() as HTMLElement;
    await act(() => superHeader.click());
    expect(navigate).toHaveBeenCalledWith(
      expect.objectContaining({ params: expect.objectContaining({ threadId: superThread.id }) }),
    );

    // Right-clicking Beta opens the child project context menu instead of jumping straight to Manage projects.
    await userEvent.click(betaMemberButton, { button: "right" });
    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(1));
    const childMenuItems = show.mock.calls[0]?.[0] as ReadonlyArray<ContextMenuItem<string>>;
    expect(childMenuItems.map((item) => item.id)).toEqual([
      "new-thread",
      "filter-project",
      "manage-projects",
      "hide-super-project-projects",
      "remove-from-super-project",
      "project-settings",
    ]);

    // Auto-expands a child project when one of its threads is the active route thread.
    const betaOlderRef = scopeThreadRef(environmentId, betaOlder.id);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: betaOlderRef });
    await act(() => betaMemberButton.click());
    await screen.rerender(
      <SidebarProvider style={{ height: 600, minHeight: 600 }}>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await vi.waitFor(() => {
      const activeChild = screen.container.querySelector<HTMLElement>(
        `[data-testid="sidebar-managed-project-thread-row"][data-thread-key="${scopedThreadKey(betaOlderRef)}"]`,
      );
      expect(activeChild?.getAttribute("aria-current")).toBe("page");
    });
  });

  it("exposes a draggable project handle on slim rows in the Settled shelf", async () => {
    using stack = new DisposableStack();
    const environmentId = EnvironmentId.make("local");
    const alpha = { ...project("alpha"), title: "Alpha" };
    const beta = { ...project("beta"), title: "Beta" };
    const activeAlpha = makeThreadFixture({
      environmentId,
      id: ThreadId.make("active-alpha"),
      projectId: alpha.id,
      title: "Active Alpha",
    });
    const settledBeta = makeThreadFixture({
      environmentId,
      id: ThreadId.make("settled-beta"),
      projectId: beta.id,
      title: "Settled Beta",
      settledOverride: "settled",
      settledAt: "2026-03-01T10:00:00.000Z",
    });
    const { setManagedProjectsSpy } = await setupSuperProjectSidebarHarness(stack, {
      projects: [alpha, beta],
      threads: [activeAlpha, settledBeta],
    });

    await using screen = await render(
      <SidebarProvider style={{ height: 600, minHeight: 600 }}>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    const shelf = screen.container.querySelector<HTMLElement>(
      '[data-sidebar-row="shelf:settled"]',
    )!;
    if (shelf.getAttribute("aria-expanded") === "false") {
      await act(() => shelf.click());
    }

    const slimRow = screen
      .getByTestId("sidebar-row-slim")
      .filter({ hasText: "Settled Beta" })
      .element();
    const slimHandle = slimRow.querySelector<HTMLElement>(
      '[data-testid="sidebar-thread-project-handle"]',
    )!;
    expect(slimHandle).not.toBeNull();

    const alphaCard = screen
      .getByTestId("sidebar-row-card")
      .filter({ hasText: "Active Alpha" })
      .element();

    await dragElementToPoint(slimHandle, elementCenter(alphaCard), () => {
      expect(alphaCard.closest("li")?.getAttribute("data-super-project-drop-over")).toBe("add");
    });

    await vi.waitFor(() => {
      expect(setManagedProjectsSpy).toHaveBeenCalledExactlyOnceWith({
        environmentId,
        input: { threadId: activeAlpha.id, managedProjectIds: [beta.id] },
      });
    });
  });

  it("hides member-project active threads from top-level Inbox while keeping pinned/filtered/search overrides, rolling up child status, and restoring on dissolve", async () => {
    using stack = new DisposableStack();
    const environmentId = EnvironmentId.make("local");
    const alpha = { ...project("alpha"), title: "Alpha" };
    const beta = { ...project("beta"), title: "Beta" };
    const gamma = { ...project("gamma"), title: "Gamma" };
    const superThread = makeThreadFixture({
      environmentId,
      id: ThreadId.make("super-nest"),
      projectId: alpha.id,
      title: "Alpha + Beta",
      managedProjectIds: [beta.id],
    });
    const betaNeedsInput = makeThreadFixture({
      environmentId,
      id: ThreadId.make("beta-input"),
      projectId: beta.id,
      title: "Beta waiting for input",
      hasPendingUserInput: true,
      updatedAt: "2026-03-02T10:00:00.000Z",
    });
    const betaPinned = makeThreadFixture({
      environmentId,
      id: ThreadId.make("beta-pinned"),
      projectId: beta.id,
      title: "Beta pinned chat",
      pinnedAt: "2026-03-02T11:00:00.000Z",
      updatedAt: "2026-03-01T10:00:00.000Z",
    });
    const gammaStandalone = makeThreadFixture({
      environmentId,
      id: ThreadId.make("gamma-chat"),
      projectId: gamma.id,
      title: "Gamma standalone chat",
    });
    await setupSuperProjectSidebarHarness(stack, {
      projects: [alpha, beta, gamma],
      threads: [superThread, betaNeedsInput, betaPinned, gammaStandalone],
    });

    const tree = () => (
      <SidebarProvider style={{ height: 600, minHeight: 600 }}>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>
    );
    await using screen = await render(tree());

    // Top-level Inbox cards include the Super Project, the pinned Beta thread, and Gamma — NOT the non-pinned Beta thread.
    const topCards = () =>
      [...screen.container.querySelectorAll<HTMLElement>('[data-testid="sidebar-row-card"]')].map(
        (el) => el.textContent ?? "",
      );
    expect(topCards().some((text) => text.includes("Alpha + Beta"))).toBe(true);
    expect(topCards().some((text) => text.includes("Beta pinned chat"))).toBe(true);
    expect(topCards().some((text) => text.includes("Gamma standalone chat"))).toBe(true);
    expect(topCards().some((text) => text.includes("Beta waiting for input"))).toBe(false);

    // Collapsed Beta member row rolls up the urgent "attention" status dot.
    const betaMemberRow = screen.container.querySelector<HTMLElement>(
      `[data-testid="sidebar-managed-project-row"][data-managed-project-id="${beta.id}"]`,
    )!;
    const statusDot = betaMemberRow.querySelector<HTMLElement>(
      '[data-testid="sidebar-managed-project-status-dot"]',
    );
    expect(statusDot?.getAttribute("data-status")).toBe("attention");

    // Expanding Beta reveals the child thread with its explicit "Input" status label and hides the collapsed dot.
    const betaButton = betaMemberRow.querySelector<HTMLButtonElement>(":scope > button")!;
    await userEvent.click(betaButton);
    await vi.waitFor(() => {
      expect(
        screen.container.querySelector(
          `[data-testid="sidebar-managed-project-row"][data-managed-project-id="${beta.id}"] [data-testid="sidebar-managed-project-status-dot"]`,
        ),
      ).toBeNull();
    });
    const childRow = screen.container.querySelector<HTMLElement>(
      `[data-testid="sidebar-managed-project-thread-row"][data-thread-key="${scopedThreadKey(scopeThreadRef(environmentId, betaNeedsInput.id))}"]`,
    )!;
    expect(
      childRow.querySelector('[data-testid="sidebar-managed-project-thread-status"]')?.textContent,
    ).toContain("Input");

    // Searching still finds the nested child thread directly.
    const searchInput = screen.getByRole("combobox", { name: "Search threads" });
    await userEvent.fill(searchInput, "waiting for input");
    await vi.waitFor(() => {
      expect(screen.container.textContent).toContain("Beta waiting for input");
    });
    await userEvent.clear(searchInput);

    // Settling the Super Project immediately restores Beta's non-pinned active thread to the top-level Inbox list.
    const settledSuper = {
      ...superThread,
      settledOverride: "settled" as const,
      settledAt: "2026-03-03T10:00:00.000Z",
    };
    vi.mocked(useQuietThreadShells).mockReturnValue([
      settledSuper,
      betaNeedsInput,
      betaPinned,
      gammaStandalone,
    ]);
    await screen.rerender(tree());
    await vi.waitFor(() => {
      expect(topCards().some((text) => text.includes("Beta waiting for input"))).toBe(true);
    });
  });
});
