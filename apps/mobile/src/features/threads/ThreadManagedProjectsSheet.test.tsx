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
} from "@zerocode/contracts";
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
  setManagedProjects: vi.fn(),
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
vi.mock("../../state/entities", () => ({
  useThreadShell: () => mockState.thread,
  useProjects: () => mockState.projects,
}));
vi.mock("../../state/session", () => ({
  useEnvironmentScope: () => mockState.canOperate,
}));
vi.mock("../../state/threads", () => ({
  threadEnvironment: { setManagedProjects: {} },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => mockState.setManagedProjects,
}));

import {
  buildManagedProjectCandidates,
  canThreadManageProjects,
  formatManagedProjectsSummary,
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
}) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mockState.thread = input.thread;
  mockState.projects = input.projects;
  mockState.canOperate = input.canOperate ?? true;
  mockState.setManagedProjects.mockReset();
  mockState.setManagedProjects.mockResolvedValue({ _tag: "Success", value: undefined });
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
});
