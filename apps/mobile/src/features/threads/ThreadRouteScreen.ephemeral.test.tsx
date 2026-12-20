import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@zerocode/client-runtime/state/shell";
import { EnvironmentId, IsoDateTime, ProjectId, ThreadId } from "@zerocode/contracts";
import * as Option from "effect/Option";
import { act, StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { makeThreadShellFixture } from "../../test-fixtures";

const mocks = vi.hoisted(() => ({
  selectedThread: null as EnvironmentThreadShell | null,
  selectedProject: null as EnvironmentProject | null,
  threadShellById: new Map<string, EnvironmentThreadShell>(),
  deleteOnLeave: vi.fn(),
  trackOpened: vi.fn(),
  track: vi.fn(),
  rememberedProjects: [] as Array<EnvironmentProject | null>,
  threadHeaderProps: null as Record<string, unknown> | null,
  navigate: vi.fn(),
  goBack: vi.fn(),
  setParams: vi.fn(),
}));

vi.mock("expo-crypto", () => ({
  randomUUID: () => "uuid-1",
  getRandomBytes: () => new Uint8Array(4),
}));
vi.mock("expo-haptics", () => ({
  selectionAsync: vi.fn(),
  impactAsync: vi.fn(),
  ImpactFeedbackStyle: { Light: "light" },
}));
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  View: ({ children }: { readonly children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("@react-navigation/native", () => ({
  StackActions: { replace: vi.fn() },
  useNavigation: () => ({
    navigate: mocks.navigate,
    goBack: mocks.goBack,
    setParams: mocks.setParams,
    dispatch: vi.fn(),
  }),
  useRoute: () => ({ name: "Thread", key: "thread-route", params: {} }),
}));
vi.mock("../../lib/ephemeralThreads", () => ({
  deleteMobileEphemeralThreadOnLeave: (...args: ReadonlyArray<unknown>) =>
    mocks.deleteOnLeave(...args),
  trackMobileEphemeralThread: (...args: ReadonlyArray<unknown>) => mocks.track(...args),
  trackOpenedMobileEphemeralThread: (...args: ReadonlyArray<unknown>) => mocks.trackOpened(...args),
}));
vi.mock("./useRememberThreadProject", () => ({
  useRememberThreadProject: (project: EnvironmentProject | null) => {
    mocks.rememberedProjects.push(project);
  },
}));
vi.mock("../../state/pending-thread-creation", () => ({
  clearPendingThreadCreationOutcome: vi.fn(),
}));
vi.mock("../../state/recover-failed-thread-draft", () => ({
  recoverFailedThreadDraft: vi.fn(),
}));
vi.mock("./ThreadManagedProjectsSheet", () => ({
  canThreadManageProjects: (thread: {
    readonly lineage: { readonly relationshipToParent: string | null };
    readonly ephemeral?: boolean;
  }) => thread.lineage.relationshipToParent !== "subagent" && thread.ephemeral !== true,
}));
vi.mock("../terminal/terminalLaunchContext", () => ({
  resolvePreferredThreadWorktreePath: () => null,
  stagePendingTerminalLaunch: vi.fn(),
}));
vi.mock("./ThreadHeader", () => ({
  ThreadHeader: (props: Record<string, unknown>) => {
    mocks.threadHeaderProps = props;
    return <div data-testid="thread-header" />;
  },
}));
vi.mock("./ThreadScreenHost", () => ({
  ThreadScreenHost: ({ children }: { readonly children?: ReactNode }) => <>{children}</>,
  ThreadScreenBinding: ({ header }: { readonly header?: ReactNode }) => <div>{header}</div>,
  ThreadScreenFallback: ({ children }: { readonly children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("./NewTaskDraftRouteScreen", () => ({
  NewTaskDraftRouteScreen: () => <div />,
}));
vi.mock("./thread-inspector-header", () => ({
  ThreadInspectorHeader: () => <div data-testid="inspector-header" />,
}));
vi.mock("./thread-inspector-preview", () => ({
  InspectorContentScope: ({ children }: { readonly children?: ReactNode }) => <>{children}</>,
  ThreadInspectorPreview: () => null,
}));
vi.mock("./GitActionProgressOverlay", () => ({ GitActionProgressOverlay: () => null }));
vi.mock("./git/GitOverviewSheet", () => ({ GitOverviewSheet: () => null }));
vi.mock("../files/thread-file-navigator-pane", () => ({ ThreadFileNavigatorPane: () => null }));
vi.mock("../layout/AdaptiveWorkspaceLayout", () => ({
  Inspector: () => null,
  useAdaptiveWorkspaceLayout: () => ({
    layout: { variant: "compact" },
    showInspector: vi.fn(),
    toggleAuxiliaryPane: vi.fn(),
  }),
  useWorkspacePaneState: () => ({ panes: { auxiliaryPaneVisible: false } }),
}));
vi.mock("../layout/workspace-inspector-sheet", () => ({
  InspectorSheetContext: {
    Consumer: ({ children }: { readonly children: (fn: null) => ReactNode }) => children(null),
  },
}));
vi.mock("../layout/workspace/useAndroidWorkspaceNavigation", () => ({
  useAndroidWorkspaceBack: () => {},
  useWorkspaceBackNavigation: () => vi.fn(),
}));
vi.mock("../layout/workspace/useSelectWorkspaceDetail", () => ({
  useSelectWorkspaceDetail: () => vi.fn(),
}));
vi.mock("../../components/ui/AppBar", () => ({ AppBar: () => null }));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../components/ui/EmptyState", () => ({ EmptyState: () => null }));
vi.mock("../../components/ui/ScreenScrollView", () => ({
  ScreenScrollView: ({ children }: { readonly children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../components/LoadingScreen", () => ({ LoadingScreen: () => null }));
vi.mock("../../native/native-glass", () => ({ NATIVE_LIQUID_GLASS_SUPPORTED: false }));
vi.mock("../../native/useOpenPullRequest", () => ({ useOpenPullRequest: () => vi.fn() }));
vi.mock("../../lib/useDelayedStatus", () => ({ useDelayedStatus: () => null }));
vi.mock("../../state/workspace", () => ({ useConnectionsReady: () => true }));
vi.mock("../connection/useRetryEnvironment", () => ({ useRetryEnvironment: () => vi.fn() }));
vi.mock("../../state/shell", () => ({
  useEnvironmentShellReadiness: () => ({ cacheRead: true, status: "live", hasError: false }),
}));
vi.mock("../../state/entities", () => ({
  useProject: (
    ref: { readonly environmentId: EnvironmentId; readonly projectId: ProjectId } | null,
  ) =>
    ref?.environmentId === ENV_ID && ref.projectId === MANAGED_PROJECT_ID
      ? { ...REAL_PROJECT, id: MANAGED_PROJECT_ID, title: "Managed app" }
      : null,
  useProjects: () => (mocks.selectedProject ? [mocks.selectedProject] : []),
  useThreadShell: (ref: { readonly threadId: ThreadId } | null) =>
    ref ? (mocks.threadShellById.get(ref.threadId) ?? null) : null,
}));
vi.mock("../../state/use-remote-environment-registry", () => ({
  useRemoteConnections: () => ({ onReconnectEnvironment: vi.fn() }),
  useRemoteConnectionStatus: () => ({ connectionState: "connected" }),
  useRemoteEnvironmentRuntime: () => ({
    connectionState: "connected",
    connectionAwaitingApproval: false,
    serverConfig: null,
  }),
}));
vi.mock("../../state/use-thread-selection", () => ({
  useThreadSelection: () => ({
    selectedThread: mocks.selectedThread,
    selectedThreadCreation: null,
    selectedThreadDetailRef: null,
    selectedThreadProject: mocks.selectedProject,
    selectedEnvironmentConnection: { environmentLabel: "MacBook" },
  }),
}));
vi.mock("../../state/use-thread-detail", () => ({
  useSelectedThreadDetailState: () => ({
    status: "live",
    data: Option.none(),
    error: Option.none(),
    history: { hasMoreHistory: false, loading: false, error: null },
  }),
}));
vi.mock("../../state/use-selected-thread-worktree", () => ({
  useSelectedThreadWorktree: () => ({ selectedThreadCwd: "/workspace/real-project" }),
}));
vi.mock("../../state/use-thread-composer-state", () => ({
  useThreadComposerState: () => ({
    modelSelection: null,
    runtimeMode: null,
    interactionMode: null,
    activeWorkStartedAt: null,
    isCompacting: false,
    compactBeforeSend: null,
    runlessWorkActive: false,
    extensionStatuses: [],
    providerSubagentStatus: null,
    selectedThreadAnnouncedRun: null,
    selectedThreadDetailBehindShell: false,
    feedbackSubmissions: [],
    dismissFeedback: vi.fn(),
    selectedThreadFeed: [],
    pendingHandoff: null,
    selectedThreadActivityRun: null,
    activeThreadBusy: false,
    interruptibleRunId: null,
    resumableRunId: null,
    queueHeld: false,
    canResume: false,
    queuedRunEdit: null,
    composerDraftKey: "draft-1",
    followUpBehavior: "queue",
    canSteerActiveTurn: false,
    isSavingQueuedEdit: false,
    cancelQueuedRunEdit: vi.fn(),
    onRemoveQueuedEditAttachment: vi.fn(),
    selectedThreadQueueCount: 0,
    selectedThreadQueuedMessages: [],
    dispatchingQueuedMessageId: null,
    onChangeDraftMessage: vi.fn(),
    onPickDraftMedia: vi.fn(),
    onPickDraftFiles: vi.fn(),
    onNativePasteImages: vi.fn(),
    onNativePasteText: vi.fn(),
    onRemoveDraftImage: vi.fn(),
    onSendMessage: vi.fn(),
    sideChatUnavailableReason: "disabled",
    onSendCommand: vi.fn(),
    canSwitchThreadProvider: false,
  }),
}));
vi.mock("../../state/use-selected-thread-git-state", () => ({
  useSelectedThreadGitState: () => ({ gitOperationLabel: null }),
}));
vi.mock("../../state/use-selected-thread-git-actions", () => ({
  useSelectedThreadGitActions: () => ({
    onPullSelectedThreadBranch: vi.fn(),
    onRunSelectedThreadGitAction: vi.fn(),
  }),
}));
vi.mock("../../state/use-selected-thread-requests", () => ({
  useSelectedThreadRequests: () => ({
    activePendingApproval: null,
    activePendingApprovals: [],
    respondingApprovalId: null,
    activePendingUserInput: null,
    activePendingUserInputDrafts: {},
    activePendingUserInputAnswers: null,
    respondingUserInputId: null,
    onRespondToApproval: vi.fn(),
    onSelectUserInputOption: vi.fn(),
    onChangeUserInputCustomAnswer: vi.fn(),
    onSubmitUserInput: vi.fn(),
    onDismissUserInput: vi.fn(),
  }),
}));
vi.mock("../../state/use-terminal-session", () => ({
  useKnownTerminalSessions: () => ({ sessions: [] }),
}));
vi.mock("../../state/use-vcs-action-state", () => ({
  dismissGitActionResult: vi.fn(),
  useGitActionProgress: () => null,
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({ data: null }),
}));
vi.mock("../../state/session", () => ({
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => vi.fn(),
}));
vi.mock("../../state/threads", () => ({
  threadEnvironment: {
    interruptTurn: {},
    resumeThreadQueue: {},
    startTurn: {},
    setRuntimeMode: {},
    setInteractionMode: {},
    loadEarlierHistory: {},
    mergeBack: {},
  },
}));
vi.mock("../../state/vcs", () => ({
  vcsEnvironment: { status: () => ({}), cancelWorktreeSetup: {} },
}));
vi.mock("./use-worktree-setup", () => ({ useWorktreeSetup: () => ({ visible: null }) }));
vi.mock("./useStartSideChat", () => ({ useStartSideChat: () => vi.fn() }));
vi.mock("./useThreadStatusAnnouncements", () => ({ useThreadStatusAnnouncements: () => {} }));
vi.mock("../settings/settings-navigation", () => ({ openSettings: vi.fn() }));

import { FullscreenThreadRouteScreen, ThreadRouteScreen } from "./ThreadRouteScreen";

const ENV_ID = EnvironmentId.make("env-1");
const PROJECT_ID = ProjectId.make("proj-1");
const MANAGED_PROJECT_ID = ProjectId.make("proj-2");
const THREAD_ID = ThreadId.make("thread-ephemeral-1");
const NOW = IsoDateTime.make("2026-01-01T00:00:00.000Z");

const REAL_PROJECT: EnvironmentProject = {
  environmentId: ENV_ID,
  id: PROJECT_ID,
  title: "ZeroCode App",
  workspaceRoot: "/workspace/real-project",
  defaultModelSelection: null,
  scripts: [
    { id: "dev", name: "Dev", command: "pnpm dev", icon: "play", runOnWorktreeCreate: false },
  ],
  createdAt: NOW,
  updatedAt: NOW,
};

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe("ThreadRouteScreen ephemeral and Super Project behavior", () => {
  afterEach(() => {
    mocks.selectedThread = null;
    mocks.selectedProject = null;
    mocks.threadShellById.clear();
    mocks.rememberedProjects.length = 0;
    mocks.threadHeaderProps = null;
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it("does not delete an ephemeral thread during React StrictMode double-mount, and deletes once truly unmounted", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const ephemeralThread = makeThreadShellFixture({
      environmentId: ENV_ID,
      projectId: PROJECT_ID,
      id: THREAD_ID,
      ephemeral: true,
      managedProjectIds: [MANAGED_PROJECT_ID],
    });
    mocks.selectedThread = ephemeralThread;
    mocks.selectedProject = REAL_PROJECT;
    mocks.threadShellById.set(THREAD_ID, ephemeralThread);

    const container = document.createElement("div");
    const root = createRoot(container);

    act(() => {
      root.render(
        <StrictMode>
          <ThreadRouteScreen
            route={
              {
                key: "thread-1",
                name: "Thread",
                params: { environmentId: ENV_ID, threadId: THREAD_ID },
              } as never
            }
          />
        </StrictMode>,
      );
    });
    await flushMicrotasks();

    // StrictMode mount -> cleanup -> remount must NOT trigger leave deletion!
    expect(mocks.deleteOnLeave).not.toHaveBeenCalled();
    expect(mocks.trackOpened).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      threadId: THREAD_ID,
    });
    // Ephemeral threads must never overwrite the remembered project.
    expect(mocks.rememberedProjects.every((project) => project === null)).toBe(true);
    // Header hides project title, managed projects, files, scripts, and git menus.
    expect(mocks.threadHeaderProps?.subtitle).toBe("MacBook");
    expect(mocks.threadHeaderProps?.subtitle).not.toContain("ZeroCode App");
    expect(mocks.threadHeaderProps?.managedProjectCount).toBe(0);
    expect(mocks.threadHeaderProps?.onPressManagedProjects).toBeUndefined();
    expect(mocks.threadHeaderProps?.hasThreadCwd).toBe(false);
    expect(mocks.threadHeaderProps?.gitControls).toMatchObject({
      hideGitMenu: true,
      hideProjectScripts: true,
      canOpenTerminal: false,
      canOpenFiles: false,
      projectScripts: [],
    });

    // Truly unmounting (leaving the chat) deletes the ephemeral thread.
    act(() => root.unmount());
    await flushMicrotasks();
    expect(mocks.deleteOnLeave).toHaveBeenCalledTimes(1);
    expect(mocks.deleteOnLeave).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      threadId: THREAD_ID,
    });
  });

  it("triggers ephemeral leave deletion when closing FullscreenThreadRouteScreen", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const ephemeralThread = makeThreadShellFixture({
      environmentId: ENV_ID,
      projectId: PROJECT_ID,
      id: THREAD_ID,
      ephemeral: true,
    });
    mocks.selectedThread = ephemeralThread;
    mocks.selectedProject = REAL_PROJECT;
    mocks.threadShellById.set(THREAD_ID, ephemeralThread);

    const container = document.createElement("div");
    const root = createRoot(container);
    act(() => {
      root.render(
        <StrictMode>
          <FullscreenThreadRouteScreen
            route={
              {
                key: "fullscreen-1",
                name: "ThreadInspectorFullscreen",
                params: { environmentId: ENV_ID, threadId: THREAD_ID },
              } as never
            }
          />
        </StrictMode>,
      );
    });
    await flushMicrotasks();
    expect(mocks.deleteOnLeave).not.toHaveBeenCalled();

    act(() => root.unmount());
    await flushMicrotasks();
    expect(mocks.deleteOnLeave).toHaveBeenCalledTimes(1);
    expect(mocks.deleteOnLeave).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      threadId: THREAD_ID,
    });
  });

  it.each(["scratch", "real"])("opens management from a %s root", (kind) => {
    const scratch = kind === "scratch";
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const superProjectThread = makeThreadShellFixture({
      environmentId: ENV_ID,
      projectId: PROJECT_ID,
      id: THREAD_ID,
      managedProjectIds: [MANAGED_PROJECT_ID],
    });
    mocks.selectedThread = superProjectThread;
    const rootProject = scratch
      ? { ...REAL_PROJECT, title: "No project", isScratch: true as const }
      : REAL_PROJECT;
    mocks.selectedProject = rootProject;
    mocks.threadShellById.set(THREAD_ID, superProjectThread);

    const container = document.createElement("div");
    const root = createRoot(container);
    using _cleanup = {
      [Symbol.dispose]() {
        act(() => root.unmount());
      },
    };

    act(() => {
      root.render(
        <ThreadRouteScreen
          route={
            {
              key: "thread-super",
              name: "Thread",
              params: { environmentId: ENV_ID, threadId: THREAD_ID },
            } as never
          }
        />,
      );
    });

    expect(mocks.rememberedProjects).toContain(rootProject);
    expect(mocks.threadHeaderProps?.subtitle).toContain(
      scratch ? "Managed app" : rootProject.title,
    );
    expect(mocks.threadHeaderProps?.subtitle).not.toContain("No project");
    expect(mocks.threadHeaderProps?.primaryIsScratch).toBe(rootProject.isScratch);
    expect(mocks.threadHeaderProps?.managedProjectCount).toBe(1);
    const controls = mocks.threadHeaderProps?.gitControls as { onOpenSshHosts?: () => void };
    expect(controls.onOpenSshHosts).toBeDefined();
    controls.onOpenSshHosts?.();
    expect(mocks.navigate).toHaveBeenCalledWith("SshHosts", {
      threadEnvironmentId: ENV_ID,
      threadId: THREAD_ID,
    });
    const onPressManagedProjects = mocks.threadHeaderProps?.onPressManagedProjects as
      | (() => void)
      | undefined;
    expect(typeof onPressManagedProjects).toBe("function");
    onPressManagedProjects!();
    expect(mocks.navigate).toHaveBeenCalledWith("ThreadManagedProjects", {
      environmentId: ENV_ID,
      threadId: THREAD_ID,
    });
  });
});
