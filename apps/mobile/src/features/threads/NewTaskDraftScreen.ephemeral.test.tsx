import type { EnvironmentProject } from "@zerocode/client-runtime/state/shell";
import { EnvironmentId, IsoDateTime, ProjectId, ProviderInstanceId } from "@zerocode/contracts";
import { Atom } from "effect/reactivity";
import { act, StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  flow: null as Record<string, unknown> | null,
  projects: [] as ReadonlyArray<EnvironmentProject>,
  clearComposerDraft: vi.fn(),
  clearComposerDraftContent: vi.fn(),
  rememberedProjects: [] as Array<EnvironmentProject | null>,
  viewportHeight: 600,
  navigate: vi.fn(),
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
  View: ({ children, testID }: { readonly children?: ReactNode; readonly testID?: string }) => (
    <div data-testid={testID}>{children}</div>
  ),
  Pressable: ({
    children,
    onPress,
    accessibilityLabel,
    accessibilityHint,
    disabled,
  }: {
    readonly children?: ReactNode;
    readonly onPress?: () => void;
    readonly accessibilityLabel?: string;
    readonly accessibilityHint?: string;
    readonly disabled?: boolean;
  }) => (
    <button
      type="button"
      aria-label={accessibilityLabel}
      data-hint={accessibilityHint}
      disabled={disabled}
      onClick={onPress}
    >
      {children}
    </button>
  ),
}));
vi.mock("react-native-keyboard-controller", () => ({
  KeyboardController: { dismiss: vi.fn() },
  KeyboardStickyView: ({ children }: { readonly children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("@react-navigation/native", () => ({
  CommonActions: { navigate: vi.fn(), setParams: vi.fn() },
  StackActions: { replace: vi.fn() },
  useIsFocused: () => true,
  useNavigation: () => ({ navigate: mocks.navigate, dispatch: vi.fn() }),
  usePreventRemove: () => {},
  useRoute: () => ({ key: "draft-route", name: "Thread", params: { draft: {} } }),
}));
vi.mock("./new-task-flow-provider", () => ({
  useNewTaskFlow: () => mocks.flow,
}));
vi.mock("./useRememberThreadProject", () => ({
  useRememberThreadProject: (project: EnvironmentProject | null) => {
    mocks.rememberedProjects.push(project);
  },
}));
vi.mock("./DraftThreadHeader", () => ({
  DraftThreadHeader: () => <div data-testid="draft-header" />,
}));
vi.mock("./DraftEnvironmentControl", () => ({
  DraftEnvironmentControl: ({ label }: { readonly label: string }) => (
    <button type="button" data-testid="env-control">
      {label}
    </button>
  ),
}));
vi.mock("./ThreadScreenHost", () => ({
  ThreadScreenFallback: ({ children }: { readonly children?: ReactNode }) => <div>{children}</div>,
  ThreadScreenBinding: ({
    draftMode,
  }: {
    readonly draftMode: {
      readonly content: (h: number, b: number, vh: number) => ReactNode;
      readonly controls: (vh: number) => ReactNode;
    };
  }) => (
    <div>
      {draftMode.content(0, 0, mocks.viewportHeight)}
      {draftMode.controls(mocks.viewportHeight)}
    </div>
  ),
}));
vi.mock("../../components/ComposerToolbar", () => ({
  ComposerInlineControl: ({
    label,
    accessibilityLabel,
    accessibilityHint,
    onPress,
    disabled,
  }: {
    readonly label: string;
    readonly accessibilityLabel?: string;
    readonly accessibilityHint?: string;
    readonly onPress?: () => void;
    readonly disabled?: boolean;
  }) => (
    <button
      type="button"
      aria-label={accessibilityLabel ?? label}
      data-hint={accessibilityHint}
      disabled={disabled}
      onClick={onPress}
    >
      {label}
    </button>
  ),
}));
vi.mock("../../components/ComposerEditor", () => ({ ComposerEditor: () => null }));
vi.mock("../../components/EnvironmentMachineSymbol", () => ({
  EnvironmentMachineSymbol: () => null,
}));
vi.mock("../../components/ui/AppBar", () => ({ AppBar: () => null }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { readonly children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../components/ui/ScreenScrollView", () => ({
  ScreenScrollView: ({ children }: { readonly children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../native/NativeScrollViewMarker", () => ({
  NativeScrollEdgeEffectsContext: ({ children }: { readonly children?: ReactNode }) => (
    <>{children}</>
  ),
}));
vi.mock("../connection/ConnectionStatusDot", () => ({ ConnectionStatusDot: () => null }));
vi.mock("../connection/connectionTone", () => ({ connectionTone: () => "neutral" }));
vi.mock("../connection/environmentStatusText", () => ({
  runtimeConnectionErrorText: () => null,
}));
vi.mock("../keyboard/hardwareKeyboardCommands", () => ({
  nextEnvironmentId: () => null,
  useHardwareKeyboardCommand: () => {},
}));
vi.mock("../layout/workspace/useAndroidWorkspaceNavigation", () => ({
  useWorkspaceBackNavigation: () => vi.fn(),
}));
vi.mock("../sharing/IncomingShareProvider", () => ({
  handedShareIdAtom: () => Atom.make(null),
  incomingShareImports: {
    importedAtom: () => Atom.make(false),
    inFlightAtom: () => Atom.make(false),
    phaseAtom: () => Atom.make("idle"),
  },
  noHandedShareIdAtom: Atom.make(null),
  useIncomingShare: () => ({ getShare: () => null, isLoading: false }),
}));
vi.mock("./incomingShareImport", () => ({
  idleShareFlagAtom: Atom.make(false),
  idleShareImportPhaseAtom: Atom.make("idle"),
}));
vi.mock("./ProjectCloneBanner", () => ({ ProjectCloneBanner: () => null }));
vi.mock("../../state/composer-attachment-uploads", () => ({
  composerAttachmentUploadBlockReason: () => null,
  composerAttachmentsStillUploading: () => false,
  composerAttachmentUploadsAtom: Atom.make({}),
}));
vi.mock("../../state/composerDraftOperations", () => ({
  abortComposerDraftOperations: vi.fn(),
}));
vi.mock("../../lib/ephemeralThreads", () => ({
  trackMobileEphemeralThread: vi.fn(),
}));
vi.mock("../../state/preferences", () => ({
  mobilePreferencesAtom: Atom.make({ _tag: "Initial" }),
}));
vi.mock("../../state/entities", () => ({
  useEnvironmentServerConfig: () => null,
  useProjects: () => mocks.projects,
}));
vi.mock("../../state/projectClones", () => ({ useProjectClone: () => null }));
vi.mock("../../state/projects", () => ({ projectEnvironment: { delete: {} } }));
vi.mock("../../state/session", () => ({
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));
vi.mock("../../state/sourceControl", () => ({
  sourceControlEnvironment: { cancelProjectClone: {}, retryProjectClone: {} },
}));
vi.mock("../../state/thread-outbox", () => ({
  enqueueThreadOutboxMessage: vi.fn(),
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../../state/use-composer-attachment-actions", () => ({
  useComposerAttachmentActions: () => ({
    onPickDraftMedia: vi.fn(),
    onPickDraftFiles: vi.fn(),
    onNativePasteImages: vi.fn(),
    onNativePasteText: vi.fn(),
  }),
}));
vi.mock("../../state/use-composer-drafts", () => ({
  composerContextImportsAtom: Atom.make({}),
  clearComposerDraft: (...args: ReadonlyArray<unknown>) => mocks.clearComposerDraft(...args),
  clearComposerDraftContent: (...args: ReadonlyArray<unknown>) =>
    mocks.clearComposerDraftContent(...args),
  getComposerDraftSnapshot: () => ({ text: "", attachments: [] }),
  updateComposerDraftSettings: vi.fn(),
  scheduleUnusedComposerAttachmentCleanup: vi.fn(),
}));
vi.mock("../../state/use-remote-environment-registry", () => ({
  useRemoteConnections: () => ({ onReconnectEnvironment: vi.fn() }),
  useRemoteEnvironmentRuntime: () => ({
    connectionState: "connected",
    connectionAwaitingApproval: false,
  }),
}));

import { NewTaskDraftScreen } from "./NewTaskDraftScreen";

const ENV_ID = EnvironmentId.make("env-1");
const SCRATCH_ID = ProjectId.make("scratch-1");
const NOW = IsoDateTime.make("2026-01-01T00:00:00.000Z");

const SCRATCH_PROJECT: EnvironmentProject = {
  environmentId: ENV_ID,
  id: SCRATCH_ID,
  title: "No project",
  workspaceRoot: "/scratch",
  isScratch: true,
  defaultModelSelection: null,
  scripts: [],
  createdAt: NOW,
  updatedAt: NOW,
};

function makeFlow(overrides: Record<string, unknown> = {}) {
  return {
    projectScopes: [],
    selectedProject: SCRATCH_PROJECT,
    selectedProjectKey: `${ENV_ID}:${SCRATCH_ID}`,
    setProject: vi.fn(),
    selectedEnvironmentId: ENV_ID,
    environments: [{ environmentId: ENV_ID, environmentLabel: "MacBook" }],
    switchEnvironment: vi.fn(),
    switchingToEnvironmentId: null,
    draftKey: "new-task:ephemeral-1",
    prompt: "unsent ephemeral text",
    attachments: [],
    submitting: false,
    ephemeral: true,
    switchingToEphemeral: false,
    isScratchDraft: true,
    canChooseWorkspace: true,
    workspaceMode: "local" as const,
    selectedBranchName: "main",
    selectedWorktreePath: null,
    workspaceCwd: "/scratch",
    availableBranches: [],
    branchesLoading: false,
    currentCheckoutBranchName: null,
    startFromOrigin: false,
    pullRequestReference: undefined,
    isGitRepo: true,
    isGitRepoKnown: true,
    tracksGitRepositories: false,
    worktreeRepositoryChoices: null,
    worktreeRepositorySelection: { label: "", needsChoice: false },
    runtimeMode: "auto",
    selectedModel: { instanceId: ProviderInstanceId.make("codex-1"), model: "gpt-5" },
    linkedEnvironments: new Map(),
    setPrompt: vi.fn(),
    removeAttachment: vi.fn(),
    setWorkspaceMode: vi.fn(),
    setEphemeral: vi.fn().mockResolvedValue(true),
    loadBranches: vi.fn(),
    resolveWorkspaceSelection: () => ({ mode: "local", branch: null, worktreePath: null }),
    buildPendingTaskMessage: vi.fn(),
    getSelectedProjectKey: () => `${ENV_ID}:${SCRATCH_ID}`,
    unopenableRouteDraft: null,
    ...overrides,
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe("NewTaskDraftScreen ephemeral UI and draft discard", () => {
  afterEach(() => {
    mocks.flow = null;
    mocks.projects = [];
    mocks.rememberedProjects.length = 0;
    mocks.viewportHeight = 600;
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it("hides all project pickers, titles, and workspace controls in ephemeral mode and uses updated hint copy", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    mocks.projects = [SCRATCH_PROJECT];
    mocks.flow = makeFlow({ ephemeral: true, canChooseWorkspace: true });

    const container = document.createElement("div");
    const root = createRoot(container);
    using _cleanup = {
      [Symbol.dispose]() {
        act(() => root.unmount());
      },
    };

    // Tall viewport: hero shows heading + environment control only, never "No project".
    act(() => {
      root.render(<NewTaskDraftScreen />);
    });

    expect(container.textContent).toContain("What should we work on?");
    expect(container.textContent).toContain("MacBook");
    expect(container.textContent).not.toContain("No project");
    expect(container.textContent).not.toContain("Current checkout");
    expect(container.querySelector('[aria-label="No project"]')).toBeNull();
    expect(mocks.rememberedProjects.every((project) => project === null)).toBe(true);

    // Compact viewport: contextControls hides the project folder control.
    mocks.viewportHeight = 300;
    act(() => {
      root.render(<NewTaskDraftScreen />);
    });

    expect(container.querySelector('[aria-label^="Project:"]')).toBeNull();
    expect(container.textContent).not.toContain("No project");
    expect(container.textContent).toContain("MacBook");

    // Non-ephemeral toggle hint says "Deletes this chat when you leave this chat".
    mocks.flow = makeFlow({ ephemeral: false, isScratchDraft: true });
    act(() => {
      root.render(<NewTaskDraftScreen />);
    });
    const ephemeralToggle = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Ephemeral chat"]',
    );
    expect(ephemeralToggle?.dataset.hint).toBe("Deletes this chat when you leave this chat");
  });

  it("discards an unsent ephemeral draft on unmount without discarding during StrictMode remount", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    mocks.projects = [SCRATCH_PROJECT];
    mocks.flow = makeFlow({ ephemeral: true, draftKey: "new-task:ephemeral-unsent" });

    const container = document.createElement("div");
    const root = createRoot(container);

    act(() => {
      root.render(
        <StrictMode>
          <NewTaskDraftScreen />
        </StrictMode>,
      );
    });
    await flushMicrotasks();

    // StrictMode mount -> cleanup -> remount must NOT discard the draft.
    expect(mocks.clearComposerDraft).not.toHaveBeenCalled();

    // Leaving the unsent ephemeral draft discards it cleanly.
    act(() => root.unmount());
    await flushMicrotasks();
    expect(mocks.clearComposerDraft).toHaveBeenCalledTimes(1);
    expect(mocks.clearComposerDraft).toHaveBeenCalledWith("new-task:ephemeral-unsent");
  });

  it("does not discard the draft when toggling ephemeral mode off before leaving", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    mocks.projects = [SCRATCH_PROJECT];
    mocks.flow = makeFlow({ ephemeral: true, draftKey: "new-task:toggled-off" });

    const container = document.createElement("div");
    const root = createRoot(container);

    act(() => {
      root.render(<NewTaskDraftScreen />);
    });

    mocks.flow = makeFlow({ ephemeral: false, draftKey: "new-task:toggled-off" });
    act(() => {
      root.render(<NewTaskDraftScreen />);
    });
    await flushMicrotasks();
    expect(mocks.clearComposerDraft).not.toHaveBeenCalled();

    act(() => root.unmount());
    await flushMicrotasks();
    expect(mocks.clearComposerDraft).not.toHaveBeenCalled();
  });
});
