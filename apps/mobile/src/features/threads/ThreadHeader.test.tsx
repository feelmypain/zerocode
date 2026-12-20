import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@zerocode/client-runtime/state/shell";
import { EnvironmentId, IsoDateTime, ProjectId, ThreadId } from "@zerocode/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { AppBarProps } from "../../components/ui/AppBar.types";
import { makeThreadShellFixture } from "../../test-fixtures";

const mocks = vi.hoisted(() => ({
  appBarProps: null as AppBarProps | null,
  goBack: vi.fn(),
  navigate: vi.fn(),
  toggleAuxiliaryPane: vi.fn(),
  startNewTask: vi.fn(),
  canOpenScope: true,
}));

vi.mock("expo-crypto", () => ({
  randomUUID: () => "uuid-1",
  getRandomBytes: () => new Uint8Array(4),
}));
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ navigate: mocks.navigate }),
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../native/useOpenPullRequest", () => ({
  useOpenPullRequest: () => vi.fn().mockResolvedValue(true),
}));
vi.mock("../../state/session", () => ({
  useEnvironmentScope: () => mocks.canOpenScope,
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({
    data: {
      isRepo: true,
      refName: "main",
      hasWorkingTreeChanges: false,
      aheadCount: 0,
      behindCount: 0,
      hasPrimaryRemote: true,
      isDefaultRef: true,
      workingTree: { files: [] },
    },
  }),
}));
vi.mock("../../state/vcs", () => ({
  vcsActionManager: { runStackedAction: () => ({}) },
  vcsEnvironment: { status: () => ({}), pull: {} },
}));
vi.mock("../../state/use-vcs-action-state", () => ({
  useVcsActionState: () => null,
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => vi.fn(),
}));
vi.mock("../layout/AdaptiveWorkspaceLayout", () => ({
  useAdaptiveWorkspaceLayout: () => ({
    toggleAuxiliaryPane: mocks.toggleAuxiliaryPane,
    startNewTask: mocks.startNewTask,
  }),
  useWorkspacePaneState: () => ({
    panes: { auxiliaryPaneVisible: false },
  }),
}));
vi.mock("../layout/workspace/useAndroidWorkspaceNavigation", () => ({
  useWorkspaceBackNavigation: () => mocks.goBack,
}));
vi.mock("../../components/ui/AppBar", () => ({
  AppBar: (props: AppBarProps) => {
    mocks.appBarProps = props;
    return (
      <div>
        <span>{props.title}</span>
        {props.subtitle ? <span data-testid="subtitle">{props.subtitle}</span> : null}
        {props.subtitleBadge ? (
          <button
            type="button"
            aria-label={props.subtitleBadge.accessibilityLabel ?? props.subtitleBadge.label}
            onClick={props.subtitleBadge.onPress}
          >
            {props.subtitleBadge.label}
          </button>
        ) : null}
      </div>
    );
  },
}));

import { DraftThreadHeader } from "./DraftThreadHeader";
import { ThreadHeader } from "./ThreadHeader";
import { threadTerminalMenu, type ThreadGitControlsProps } from "./ThreadGitControls";

const ENV_ID = EnvironmentId.make("env-1");
const PROJECT_ID = ProjectId.make("project-1");
const THREAD_ID = ThreadId.make("thread-1");

function makeGitControls(overrides: Partial<ThreadGitControlsProps> = {}): ThreadGitControlsProps {
  return {
    environmentId: ENV_ID,
    threadId: THREAD_ID,
    currentBranch: "main",
    gitStatus: null,
    gitOperationLabel: null,
    canOpenTerminal: true,
    canOperateTerminal: true,
    canOpenFiles: true,
    projectScripts: [
      {
        id: "dev",
        name: "Dev",
        command: "pnpm dev",
        icon: "play",
        runOnWorktreeCreate: false,
      },
    ],
    terminalSessions: [],
    onOpenTerminal: vi.fn(),
    onOpenNewTerminal: vi.fn(),
    onRunProjectScript: vi.fn().mockResolvedValue(undefined),
    onPull: vi.fn().mockResolvedValue(undefined),
    onRunAction: vi.fn().mockResolvedValue(null),
    ...overrides,
  };
}

describe("ThreadHeader and DraftThreadHeader", () => {
  afterEach(() => {
    mocks.appBarProps = null;
    vi.clearAllMocks();
  });

  it.each([
    { scratch: false, count: 2, label: "+2 projects" },
    { scratch: true, count: 1, label: "1 project" },
  ])("opens managed projects from the $label badge", ({ scratch, count, label }) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const onPressManagedProjects = vi.fn();
    const container = document.createElement("div");
    const root = createRoot(container);
    using _cleanup = {
      [Symbol.dispose]() {
        act(() => root.unmount());
        vi.unstubAllGlobals();
      },
    };

    act(() => {
      root.render(
        <ThreadHeader
          title="Super Project Chat"
          subtitle="Core"
          managedProjectCount={count}
          primaryIsScratch={scratch}
          onPressManagedProjects={onPressManagedProjects}
          gitControls={makeGitControls()}
          hasThreadCwd
          inspectorMode={null}
          onOpenFilesInspector={vi.fn()}
        />,
      );
    });

    const badge = container.querySelector<HTMLButtonElement>("button");
    expect(badge?.textContent).toBe(label);
    expect(mocks.appBarProps?.subtitle).toBe("Core");
    expect(mocks.appBarProps?.subtitleBadge?.label).toBe(label);

    act(() => {
      badge!.click();
    });
    expect(onPressManagedProjects).toHaveBeenCalledTimes(1);
  });

  it("hides managed project badge, files action, git menu, and project scripts on ephemeral threads", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const onPressManagedProjects = vi.fn();
    const container = document.createElement("div");
    const root = createRoot(container);
    using _cleanup = {
      [Symbol.dispose]() {
        act(() => root.unmount());
        vi.unstubAllGlobals();
      },
    };

    act(() => {
      root.render(
        <ThreadHeader
          title="Quick Chat"
          subtitle="MacBook"
          ephemeral
          managedProjectCount={3}
          onPressManagedProjects={onPressManagedProjects}
          gitControls={makeGitControls({ canOpenTerminal: false })}
          hasThreadCwd
          inspectorMode={null}
          onOpenFilesInspector={vi.fn()}
        />,
      );
    });

    expect(mocks.appBarProps?.subtitle).toBe("Ephemeral · MacBook");
    expect(mocks.appBarProps?.subtitleBadge).toBeNull();
    expect(mocks.appBarProps?.actions).toEqual([]);
    expect(mocks.appBarProps?.menus).toEqual([]);

    // Even when terminal is openable, hideProjectScripts removes the "No project scripts" placeholder too.
    const terminalMenu = threadTerminalMenu(
      makeGitControls({ hideProjectScripts: true, projectScripts: [] }),
    );
    expect(terminalMenu?.items.some((item) => item.id.startsWith("script-"))).toBe(false);
  });

  it("hides files, git, and project script actions on DraftThreadHeader when ephemeral", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const now = IsoDateTime.make("2026-01-01T00:00:00.000Z");
    const project: EnvironmentProject = {
      environmentId: ENV_ID,
      id: PROJECT_ID,
      title: "Secret Repo",
      workspaceRoot: "/workspace/secret",
      defaultModelSelection: null,
      scripts: [],
      createdAt: now,
      updatedAt: now,
    };
    const thread: EnvironmentThreadShell = makeThreadShellFixture({
      environmentId: ENV_ID,
      projectId: PROJECT_ID,
      id: THREAD_ID,
      ephemeral: true,
    });
    const container = document.createElement("div");
    const root = createRoot(container);
    using _cleanup = {
      [Symbol.dispose]() {
        act(() => root.unmount());
        vi.unstubAllGlobals();
      },
    };

    act(() => {
      root.render(<DraftThreadHeader thread={thread} project={project} cwd="/workspace/secret" />);
    });

    expect(mocks.appBarProps?.subtitle).toBe("Ephemeral");
    expect(mocks.appBarProps?.actions).toEqual([]);
    expect(mocks.appBarProps?.menus).toEqual([]);
  });
});
