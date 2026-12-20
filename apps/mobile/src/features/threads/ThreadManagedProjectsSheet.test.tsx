import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@zerocode/client-runtime/state/shell";
import {
  EnvironmentId,
  IsoDateTime,
  ProjectId,
  THREAD_MANAGED_PROJECTS_MAX,
  ThreadId,
  type EditorId,
  type FileManagerRevealKind,
} from "@zerocode/contracts";
import * as Cause from "effect/Cause";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { makeThreadShellFixture } from "../../test-fixtures";

interface MockSearchProps {
  readonly value: string;
  readonly onChangeText: (value: string) => void;
  readonly placeholder: string;
}

interface MockSelectionRowProps {
  readonly title: string;
  readonly subtitle?: string;
  readonly selected: boolean;
  readonly disabled?: boolean;
  readonly onPress: () => void;
}

const mockState = vi.hoisted(() => ({
  Slot: ({ children }: { readonly children?: ReactNode }) => children,
  thread: null as EnvironmentThreadShell | null,
  projects: [] as ReadonlyArray<EnvironmentProject>,
  canOperate: true,
  canOpenInEditor: true,
  serverConfig: null as {
    readonly availableEditors: ReadonlyArray<EditorId>;
    readonly shellRevealInFileManagerKind?: FileManagerRevealKind;
    readonly scratchWorkspaceRoot?: string;
  } | null,
  setManagedProjectsCommandToken: { kind: "setManagedProjects" },
  openInEditorCommandToken: { kind: "openInEditor" },
  setManagedProjects: vi.fn(),
  openInEditor: vi.fn(),
  alert: vi.fn(),
  goBack: vi.fn(),
  appBar: null as {
    readonly title: string;
    readonly subtitle?: string | null;
    readonly search?: MockSearchProps;
  } | null,
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  View: mockState.Slot,
  Pressable: ({
    children,
    onPress,
    disabled,
    accessibilityLabel,
  }: {
    readonly children?: ReactNode;
    readonly onPress?: () => void;
    readonly disabled?: boolean;
    readonly accessibilityLabel?: string;
  }) => (
    <button aria-label={accessibilityLabel} disabled={disabled} onClick={onPress} type="button">
      {children}
    </button>
  ),
}));
vi.mock("react-native-reanimated", () => {
  const chainable = {
    duration: () => chainable,
    easing: () => chainable,
    reduceMotion: () => chainable,
  };
  return {
    default: {
      View: mockState.Slot,
    },
    Easing: { bezier: () => () => 0 },
    FadeIn: chainable,
    FadeOut: chainable,
    LinearTransition: chainable,
    ReduceMotion: { System: "system" },
    useAnimatedStyle: () => ({}),
    useSharedValue: (initial: number) => ({ value: initial, set: () => {} }),
    withTiming: (value: number) => value,
  };
});
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ goBack: mockState.goBack }),
}));
vi.mock("expo-haptics", () => ({
  selectionAsync: () => Promise.resolve(),
}));
vi.mock("../../components/ProjectFavicon", () => ({ ProjectFavicon: () => null }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({ AppText: mockState.Slot }));
vi.mock("../../components/ui/ScreenContent", () => ({ ScreenContent: mockState.Slot }));
vi.mock("../../components/ui/Dialog", () => ({
  alert: (...args: unknown[]) => mockState.alert(...args),
}));
vi.mock("../../components/ui/useBarInset", () => ({
  useSearchToolbarInset: () => 0,
  useUnadjustedBottomInset: () => 0,
}));
vi.mock("../../native/NativeScrollViewMarker", () => ({
  NativeScrollView: mockState.Slot,
}));
vi.mock("../../components/ui/AppBar", () => ({
  AppBar: (props: {
    readonly title: string;
    readonly subtitle?: string | null;
    readonly search?: MockSearchProps;
  }) => {
    mockState.appBar = props;
    return (
      <div>
        <span>{props.title}</span>
        {props.subtitle ? <span>{props.subtitle}</span> : null}
        {props.search ? (
          <input
            aria-label={props.search.placeholder}
            value={props.search.value}
            onChange={(event) => props.search?.onChangeText(event.target.value)}
          />
        ) : null}
      </div>
    );
  },
}));
vi.mock("../../components/ui/SelectionRow", () => ({
  SelectionRow: (props: MockSelectionRowProps) => (
    <button
      role="checkbox"
      aria-checked={props.selected}
      disabled={props.disabled}
      onClick={props.onPress}
      type="button"
    >
      {props.title}
      {props.subtitle ? ` — ${props.subtitle}` : ""}
    </button>
  ),
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: () => mockState.canOpenInEditor,
}));
vi.mock("../../components/ui/Menu", () => ({
  Menu: (props: {
    readonly title?: string;
    readonly accessibilityLabel?: string;
    readonly actions: ReadonlyArray<{ readonly id?: string; readonly title: string }>;
    readonly onPressAction?: (event: { readonly nativeEvent: { readonly event: string } }) => void;
    readonly children?: ReactNode;
  }) => (
    <div data-menu-title={props.title} aria-label={props.accessibilityLabel}>
      {props.children}
      {props.actions.map((action) => (
        <button
          key={action.id ?? action.title}
          data-menu-action={action.id}
          aria-label={`${props.accessibilityLabel ?? props.title ?? "Menu"}: ${action.title}`}
          type="button"
          onClick={() => props.onPressAction?.({ nativeEvent: { event: action.id ?? "" } })}
        >
          {action.title}
        </button>
      ))}
    </div>
  ),
}));
vi.mock("../../components/ui/Toast", () => ({
  Toast: (props: {
    readonly tone?: string;
    readonly message: string;
    readonly description?: string;
  }) => (
    <div role="status" data-toast-tone={props.tone}>
      {props.message}
      {props.description ? ` — ${props.description}` : ""}
    </div>
  ),
}));
vi.mock("../../state/entities", () => ({
  useThreadShell: () => mockState.thread,
  useProjects: () => mockState.projects,
  useEnvironmentServerConfig: () => mockState.serverConfig,
}));
vi.mock("../../state/session", () => ({
  useEnvironmentScope: () => mockState.canOperate,
}));
vi.mock("../../state/shell", () => ({
  shellEnvironment: {
    openInEditor: Object.assign(mockState.openInEditorCommandToken, {
      permissionAtom: () => ({}),
    }),
  },
}));
vi.mock("../../state/threads", () => ({
  threadEnvironment: { setManagedProjects: mockState.setManagedProjectsCommandToken },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) =>
    command === mockState.openInEditorCommandToken
      ? mockState.openInEditor
      : mockState.setManagedProjects,
}));

import {
  buildManagedProjectCandidates,
  canThreadManageProjects,
  formatManagedProjectsSummary,
  resolveHostEditorLabel,
  THREAD_MANAGED_PROJECTS_VISIBLE,
  ThreadManagedProjectsSheet,
  toggleManagedProjectSelection,
} from "./ThreadManagedProjectsSheet";

const ENV_ID = EnvironmentId.make("env-1");
const OTHER_ENV_ID = EnvironmentId.make("env-2");
const THREAD_ID = ThreadId.make("thread-1");
const PRIMARY_ID = ProjectId.make("project-primary");

function makeProject(id: string, overrides: Partial<EnvironmentProject> = {}): EnvironmentProject {
  const now = IsoDateTime.make("2026-01-01T00:00:00.000Z");
  return {
    environmentId: ENV_ID,
    id: ProjectId.make(id),
    title: id,
    workspaceRoot: `/workspace/${id}`,
    defaultModelSelection: null,
    scripts: [],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function setupSheet(input: {
  readonly thread: EnvironmentThreadShell | null;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly canOperate?: boolean;
  readonly canOpenInEditor?: boolean;
  readonly serverConfig?: {
    readonly availableEditors: ReadonlyArray<EditorId>;
    readonly shellRevealInFileManagerKind?: FileManagerRevealKind;
    readonly scratchWorkspaceRoot?: string;
  } | null;
}) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mockState.thread = input.thread;
  mockState.projects = input.projects;
  mockState.canOperate = input.canOperate ?? true;
  mockState.canOpenInEditor = input.canOpenInEditor ?? true;
  mockState.serverConfig = input.serverConfig ?? null;
  mockState.setManagedProjects.mockReset();
  mockState.setManagedProjects.mockResolvedValue({ _tag: "Success", value: undefined });
  mockState.openInEditor.mockReset();
  mockState.openInEditor.mockResolvedValue({ _tag: "Success", value: undefined });
  mockState.alert.mockReset();
  mockState.goBack.mockReset();
  mockState.appBar = null;

  const container = document.createElement("div");
  const root = createRoot(container);
  const render = () =>
    act(() => {
      root.render(
        <ThreadManagedProjectsSheet
          route={{ params: { environmentId: ENV_ID, threadId: THREAD_ID } }}
        />,
      );
    });
  render();

  const checkboxes = () =>
    Array.from(container.querySelectorAll<HTMLButtonElement>('[role="checkbox"]'));
  const checkboxByTitle = (title: string) => {
    const match = checkboxes().find((node) => node.textContent?.startsWith(title));
    if (!match) {
      throw new Error(
        `Missing checkbox "${title}". Found: ${checkboxes()
          .map((n) => n.textContent)
          .join(", ")}`,
      );
    }
    return match;
  };

  return {
    container,
    render,
    checkboxes,
    checkboxByTitle,
    [Symbol.dispose]() {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    },
  };
}

describe("ThreadManagedProjectsSheet logic", () => {
  it("normalizes selections, excludes primary, and enforces THREAD_MANAGED_PROJECTS_MAX = 16", () => {
    const ids = Array.from({ length: THREAD_MANAGED_PROJECTS_MAX }, (_, index) =>
      ProjectId.make(`managed-${index + 1}`),
    );
    const extraId = ProjectId.make("managed-17");

    expect(
      toggleManagedProjectSelection({
        currentIds: [],
        primaryProjectId: PRIMARY_ID,
        targetProjectId: PRIMARY_ID,
      }),
    ).toBeNull();

    // At the 16-project cap, adding another project is blocked while removing still works.
    expect(
      toggleManagedProjectSelection({
        currentIds: ids,
        primaryProjectId: PRIMARY_ID,
        targetProjectId: extraId,
      }),
    ).toBeNull();

    const afterRemove = toggleManagedProjectSelection({
      currentIds: ids,
      primaryProjectId: PRIMARY_ID,
      targetProjectId: ids[0]!,
    });
    expect(afterRemove).toHaveLength(THREAD_MANAGED_PROJECTS_MAX - 1);
    expect(afterRemove).not.toContain(ids[0]);
  });

  it("keeps attached archived and missing projects detachable while hiding unattached archived or scratch ones", () => {
    const archivedAttached = makeProject("archived-attached", {
      title: "Legacy API",
      archivedAt: IsoDateTime.make("2026-01-02T00:00:00.000Z"),
    });
    const archivedUnattached = makeProject("archived-unattached", {
      title: "Old Docs",
      archivedAt: IsoDateTime.make("2026-01-02T00:00:00.000Z"),
    });
    const scratch = makeProject("scratch", { title: "Scratch", isScratch: true });
    const missingId = ProjectId.make("deleted-project");
    const pinnedAvailable = makeProject("pinned", {
      title: "Zeta",
      pinnedAt: IsoDateTime.make("2026-01-02T00:00:00.000Z"),
    });
    const regularAvailable = makeProject("alpha", { title: "Alpha" });

    const groups = buildManagedProjectCandidates({
      primaryProjectId: PRIMARY_ID,
      managedProjectIds: [PRIMARY_ID, archivedAttached.id, missingId],
      projects: [
        makeProject(String(PRIMARY_ID), { title: "Primary" }),
        archivedAttached,
        archivedUnattached,
        scratch,
        regularAvailable,
        pinnedAvailable,
      ],
      query: "",
    });

    expect(
      groups.attached.map((item) => ({
        id: item.projectId,
        archived: item.archived,
        missing: item.missing,
      })),
    ).toEqual([
      { id: archivedAttached.id, archived: true, missing: false },
      { id: missingId, archived: false, missing: true },
    ]);
    expect(groups.available.map((item) => item.projectId)).toEqual([
      pinnedAvailable.id,
      regularAvailable.id,
    ]);
  });

  it("formats summaries and rejects subagent threads", () => {
    const api = makeProject("api", { title: "API" });
    const web = makeProject("web", { title: "Web" });
    const index = new Map([
      [api.id, api],
      [web.id, web],
    ]);

    expect(
      formatManagedProjectsSummary({
        primaryProjectId: PRIMARY_ID,
        managedProjectIds: [],
        projectById: index,
      }),
    ).toBe("None");
    expect(
      formatManagedProjectsSummary({
        primaryProjectId: PRIMARY_ID,
        managedProjectIds: [api.id],
        projectById: index,
      }),
    ).toBe("API");
    expect(
      formatManagedProjectsSummary({
        primaryProjectId: PRIMARY_ID,
        managedProjectIds: [api.id, web.id],
        projectById: index,
      }),
    ).toBe("2 projects");

    const normal = makeThreadShellFixture({ environmentId: ENV_ID, id: THREAD_ID });
    const subagent = makeThreadShellFixture({
      environmentId: ENV_ID,
      id: THREAD_ID,
      lineage: {
        rootThreadId: ThreadId.make("root"),
        parentThreadId: ThreadId.make("root"),
        relationshipToParent: "subagent",
      },
    });
    const ephemeral = makeThreadShellFixture({
      environmentId: ENV_ID,
      id: THREAD_ID,
      ephemeral: true,
    });
    expect(canThreadManageProjects(normal)).toBe(true);
    expect(canThreadManageProjects(subagent)).toBe(false);
    expect(canThreadManageProjects(ephemeral)).toBe(false);
  });
});

describe("ThreadManagedProjectsSheet", () => {
  it("hides the scratch backing folder and lets the user detach the only real project", async () => {
    const scratch = makeProject(String(PRIMARY_ID), { title: "No project", isScratch: true });
    const attached = makeProject("attached", { title: "Attached project" });
    const thread = makeThreadShellFixture({
      environmentId: ENV_ID,
      id: THREAD_ID,
      projectId: scratch.id,
      managedProjectIds: [attached.id],
    });
    using screen = setupSheet({ thread, projects: [scratch, attached] });
    expect(screen.container.textContent).not.toContain("Primary");
    expect(screen.container.textContent).not.toContain(scratch.title);
    expect(screen.container.textContent).not.toContain(scratch.workspaceRoot);
    expect(screen.container.textContent).toContain("Attached (1)");
    const row = screen.checkboxByTitle(attached.title);
    expect(row.getAttribute("aria-checked")).toBe("true");
    expect(row.disabled).toBe(false);
    await act(async () => {
      row.click();
    });
    expect(mockState.setManagedProjects).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: { threadId: THREAD_ID, managedProjectIds: [] },
    });
    mockState.thread = { ...thread, managedProjectIds: [] };
    screen.render();
    expect(screen.checkboxByTitle(attached.title).getAttribute("aria-checked")).toBe("false");
    expect(screen.container.textContent).not.toContain("Primary");
    expect(screen.container.querySelector('[aria-label="Remove all managed projects"]')).toBeNull();
  });

  it("adds, detaches archived projects, filters by search, and supports Remove all", async () => {
    const primary = makeProject(String(PRIMARY_ID), { title: "Primary App" });
    const api = makeProject("api", { title: "API Service", workspaceRoot: "/code/api" });
    const archived = makeProject("legacy", {
      title: "Legacy Worker",
      archivedAt: IsoDateTime.make("2026-02-01T00:00:00.000Z"),
    });
    const otherEnv = makeProject("other-env", {
      environmentId: OTHER_ENV_ID,
      title: "Other Machine",
    });

    using screen = setupSheet({
      thread: makeThreadShellFixture({
        environmentId: ENV_ID,
        id: THREAD_ID,
        projectId: PRIMARY_ID,
        managedProjectIds: [archived.id],
      }),
      projects: [primary, api, archived, otherEnv],
    });

    expect(screen.checkboxes().map((node) => node.textContent)).toEqual([
      "Legacy Worker — Archived · /workspace/legacy",
      "API Service — /code/api",
    ]);
    expect(screen.container.textContent).not.toContain("Other Machine");

    // Attaching an available project sends the normalized list with the new id appended.
    await act(async () => {
      screen.checkboxByTitle("API Service").click();
    });
    expect(mockState.setManagedProjects).toHaveBeenLastCalledWith({
      environmentId: ENV_ID,
      input: {
        threadId: THREAD_ID,
        managedProjectIds: [archived.id, api.id],
      },
    });

    // Detaching an attached archived project removes it cleanly.
    await act(async () => {
      screen.checkboxByTitle("Legacy Worker").click();
    });
    expect(mockState.setManagedProjects).toHaveBeenLastCalledWith({
      environmentId: ENV_ID,
      input: {
        threadId: THREAD_ID,
        managedProjectIds: [],
      },
    });

    // Remove all clears every attached managed project in one action.
    const removeAllButton = screen.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Remove all managed projects"]',
    );
    expect(removeAllButton).not.toBeNull();
    await act(async () => {
      removeAllButton!.click();
    });
    expect(mockState.setManagedProjects).toHaveBeenLastCalledWith({
      environmentId: ENV_ID,
      input: {
        threadId: THREAD_ID,
        managedProjectIds: [],
      },
    });

    // Search narrows rows by workspace path as well as title.
    await act(async () => {
      mockState.appBar?.search?.onChangeText("/code/api");
    });
    expect(screen.checkboxes().map((node) => node.textContent)).toEqual([
      "API Service — /code/api",
    ]);
  });

  it("disables adding new projects at THREAD_MANAGED_PROJECTS_MAX while keeping attached ones detachable", async () => {
    const attachedProjects = Array.from({ length: THREAD_MANAGED_PROJECTS_MAX }, (_, index) =>
      makeProject(`managed-${index + 1}`, { title: `Managed ${index + 1}` }),
    );
    const extraProject = makeProject("managed-17", { title: "Managed 17" });

    using screen = setupSheet({
      thread: makeThreadShellFixture({
        environmentId: ENV_ID,
        id: THREAD_ID,
        projectId: PRIMARY_ID,
        managedProjectIds: attachedProjects.map((project) => project.id),
      }),
      projects: [makeProject(String(PRIMARY_ID)), ...attachedProjects, extraProject],
    });

    expect(screen.container.textContent).toContain(`16 / ${THREAD_MANAGED_PROJECTS_MAX} attached`);
    expect(screen.container.textContent).toContain("Limit reached");
    expect(screen.checkboxByTitle("Managed 17").disabled).toBe(true);
    expect(screen.checkboxByTitle("Managed 1").disabled).toBe(false);

    await act(async () => {
      screen.checkboxByTitle("Managed 1").click();
    });
    expect(mockState.setManagedProjects).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: {
        threadId: THREAD_ID,
        managedProjectIds: attachedProjects.slice(1).map((project) => project.id),
      },
    });
  });

  it("disables edits when operate permission is missing or the thread is a subagent", async () => {
    const api = makeProject("api", { title: "API" });
    const web = makeProject("web", { title: "Web" });

    {
      using screen = setupSheet({
        thread: makeThreadShellFixture({
          environmentId: ENV_ID,
          id: THREAD_ID,
          projectId: PRIMARY_ID,
          managedProjectIds: [api.id],
        }),
        projects: [makeProject(String(PRIMARY_ID)), api, web],
        canOperate: false,
      });

      expect(screen.container.textContent).toContain(
        "This connection cannot change managed projects.",
      );
      expect(screen.checkboxByTitle("API").disabled).toBe(true);
      expect(screen.checkboxByTitle("Web").disabled).toBe(true);
      expect(
        screen.container.querySelector('button[aria-label="Remove all managed projects"]'),
      ).toBeNull();
    }

    {
      using screen = setupSheet({
        thread: makeThreadShellFixture({
          environmentId: ENV_ID,
          id: THREAD_ID,
          projectId: PRIMARY_ID,
          managedProjectIds: [api.id],
          lineage: {
            rootThreadId: ThreadId.make("root"),
            parentThreadId: ThreadId.make("root"),
            relationshipToParent: "subagent",
          },
        }),
        projects: [makeProject(String(PRIMARY_ID)), api, web],
        canOperate: true,
      });

      expect(screen.container.textContent).toContain(
        "Subagent threads cannot manage additional projects.",
      );
      expect(screen.checkboxByTitle("API").disabled).toBe(true);
      expect(screen.checkboxByTitle("Web").disabled).toBe(true);
    }

    {
      using screen = setupSheet({
        thread: makeThreadShellFixture({
          environmentId: ENV_ID,
          id: THREAD_ID,
          projectId: PRIMARY_ID,
          managedProjectIds: [api.id],
          ephemeral: true,
        }),
        projects: [makeProject(String(PRIMARY_ID)), api, web],
        canOperate: true,
      });

      expect(screen.container.textContent).toContain(
        "Ephemeral chats cannot manage additional projects.",
      );
      expect(screen.checkboxByTitle("API").disabled).toBe(true);
      expect(screen.checkboxByTitle("Web").disabled).toBe(true);
    }
  });

  it("caps attached projects to 4 until expanded and always shows all matches while searching", async () => {
    const attachedProjects = Array.from({ length: 6 }, (_, index) =>
      makeProject(`managed-${index + 1}`, { title: `Managed ${index + 1}` }),
    );
    using screen = setupSheet({
      thread: makeThreadShellFixture({
        environmentId: ENV_ID,
        id: THREAD_ID,
        projectId: PRIMARY_ID,
        managedProjectIds: attachedProjects.map((project) => project.id),
      }),
      projects: [makeProject(String(PRIMARY_ID), { title: "Primary" }), ...attachedProjects],
    });

    expect(THREAD_MANAGED_PROJECTS_VISIBLE).toBe(4);
    expect(screen.checkboxes()).toHaveLength(4);
    expect(screen.container.textContent).toContain("Show 2 more");
    expect(screen.container.textContent).not.toContain("Managed 5");

    const showMoreButton = screen.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Show 2 more"]',
    );
    expect(showMoreButton).not.toBeNull();
    act(() => {
      showMoreButton!.click();
    });
    expect(screen.checkboxes()).toHaveLength(6);
    expect(screen.container.textContent).toContain("Managed 6");
    expect(screen.container.textContent).toContain("Show less");

    // Collapsing again hides overflow, while searching reveals every matching project immediately.
    const showLessButton = screen.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Show less"]',
    );
    act(() => {
      showLessButton!.click();
    });
    expect(screen.checkboxes()).toHaveLength(4);

    await act(async () => {
      mockState.appBar?.search?.onChangeText("Managed");
    });
    expect(screen.checkboxes()).toHaveLength(6);
    expect(screen.container.querySelector('button[aria-label="Show 2 more"]')).toBeNull();
  });

  it("offers Open on host in editor for primary and attached projects with toast feedback", async () => {
    expect(resolveHostEditorLabel("cursor")).toBe("Cursor");
    expect(resolveHostEditorLabel("vscode")).toBe("VS Code");
    expect(resolveHostEditorLabel("file-manager", "finder")).toBe("Finder");
    expect(resolveHostEditorLabel("file-manager", "file-explorer")).toBe("File Explorer");

    const primary = makeProject(String(PRIMARY_ID), {
      title: "Primary App",
      workspaceRoot: "/code/primary",
    });
    const api = makeProject("api", {
      title: "API Service",
      workspaceRoot: "/code/api",
    });

    using screen = setupSheet({
      thread: makeThreadShellFixture({
        environmentId: ENV_ID,
        id: THREAD_ID,
        projectId: PRIMARY_ID,
        worktreePath: "/code/primary-wt",
        managedProjectIds: [api.id],
      }),
      projects: [primary, api],
      canOpenInEditor: true,
      serverConfig: {
        availableEditors: ["cursor", "vscode", "file-manager"],
        shellRevealInFileManagerKind: "finder",
      },
    });

    // Primary project uses thread.worktreePath when set.
    const openPrimaryInCursor = screen.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Open Primary App on host in…: Cursor"]',
    );
    expect(openPrimaryInCursor).not.toBeNull();
    await act(async () => {
      openPrimaryInCursor!.click();
    });
    expect(mockState.openInEditor).toHaveBeenLastCalledWith({
      environmentId: ENV_ID,
      input: { cwd: "/code/primary-wt", editor: "cursor" },
    });
    expect(screen.container.querySelector('[role="status"]')?.textContent).toContain(
      "Opened Primary App in Cursor",
    );

    // Attached managed project uses its workspaceRoot and surfaces error toasts on failure.
    mockState.openInEditor.mockResolvedValueOnce({
      _tag: "Failure",
      cause: Cause.fail(new Error("Editor command not found")),
    });
    const openApiInFinder = screen.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Open API Service on host in…: Finder"]',
    );
    expect(openApiInFinder).not.toBeNull();
    await act(async () => {
      openApiInFinder!.click();
    });
    expect(mockState.openInEditor).toHaveBeenLastCalledWith({
      environmentId: ENV_ID,
      input: { cwd: "/code/api", editor: "file-manager" },
    });
    const errorToast = screen.container.querySelector('[role="status"]');
    expect(errorToast?.getAttribute("data-toast-tone")).toBe("danger");
    expect(errorToast?.textContent).toContain("Could not open API Service in Finder");
  });

  it("hides Open on host menus when permission is missing or no editors are available", () => {
    const primary = makeProject(String(PRIMARY_ID), { title: "Primary App" });
    const api = makeProject("api", { title: "API Service" });
    {
      using screen = setupSheet({
        thread: makeThreadShellFixture({
          environmentId: ENV_ID,
          id: THREAD_ID,
          projectId: PRIMARY_ID,
          managedProjectIds: [api.id],
        }),
        projects: [primary, api],
        canOpenInEditor: false,
        serverConfig: { availableEditors: ["cursor"] },
      });
      expect(screen.container.querySelector('[data-menu-title="Open on host in…"]')).toBeNull();
    }
    {
      using screen = setupSheet({
        thread: makeThreadShellFixture({
          environmentId: ENV_ID,
          id: THREAD_ID,
          projectId: PRIMARY_ID,
          managedProjectIds: [api.id],
        }),
        projects: [primary, api],
        canOpenInEditor: true,
        serverConfig: { availableEditors: [] },
      });
      expect(screen.container.querySelector('[data-menu-title="Open on host in…"]')).toBeNull();
    }
  });
});
