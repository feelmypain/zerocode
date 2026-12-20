import type { EnvironmentThreadShell } from "@zerocode/client-runtime/state/shell";
import {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ServerConfig,
} from "@zerocode/contracts";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  navigation: {
    navigate: vi.fn(),
    dispatch: vi.fn(),
    isFocused: () => true,
    addListener: () => () => {},
  },
  openSettingsPage: vi.fn(),
  openModelSettings: vi.fn(),
  dismissKeyboard: vi.fn(),
  confirm: vi.fn(),
  editDraft: vi.fn(),
  uploadText: vi.fn(async () => {}),
}));

vi.mock("react-native", () => ({
  Keyboard: { dismiss: mocks.dismissKeyboard },
  Platform: { OS: "ios" },
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock("react-native-reanimated", () => ({
  default: {
    View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  },
  FadeIn: {
    duration: () => ({}),
    delay: () => ({ duration: () => ({ reduceMotion: () => ({}) }) }),
  },
  FadeOut: { duration: () => ({}) },
  ReduceMotion: { System: "system" },
}));

vi.mock("@react-navigation/native", () => ({
  StackActions: { push: vi.fn() },
  useFocusEffect: () => {},
  useNavigation: () => mocks.navigation,
}));

vi.mock("@effect/atom-react", () => ({
  useAtomValue: () => ({}),
}));

vi.mock("../../components/ui/Button", () => ({
  Button: ({ label, onPress }: { label: string; onPress?: () => void }) => (
    <button type="button" onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn(), confirm: mocks.confirm }));
vi.mock("../ssh/SshAgentNotice", () => ({ SshAgentNotice: () => null }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ui/FilePreviewModal", () => ({ FilePreviewModal: () => null }));
vi.mock("../../components/ui/VideoPreviewModal", () => ({ VideoPreviewModal: () => null }));
vi.mock("../../components/ui/Menu", () => ({
  Menu: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../components/ComposerAttachmentStrip", () => ({
  ComposerAttachmentStrip: () => null,
  ComposerAttachmentThumbnail: () => null,
}));
vi.mock("../../components/ComposerEditor", () => ({
  ComposerEditor: ({ onPasteText }: { onPasteText: (paste: { text: string }) => void }) => (
    <button
      type="button"
      onClick={() =>
        onPasteText({ text: "-----BEGIN OPENSSH PRIVATE KEY-----\n" + "x".repeat(12_000) })
      }
    >
      Paste SSH fixture
    </button>
  ),
}));
vi.mock("../../components/ComposerModelControl", () => ({ ComposerModelControl: () => null }));
vi.mock("../../components/ComposerSurface", () => ({
  COMPOSER_BOTTOM_GUTTER: 8,
  COMPOSER_TRANSITION_DURATION_MS: 180,
  INLINE_EDITOR_MIN_WIDTH: 120,
  ComposerSurface: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  useComposerChrome: () => ({ usesLargeControls: false, paddingVertical: 6 }),
  useCompactComposerEditor: () => ({
    isExpanded: false,
    onRowLayout: vi.fn(),
    onEditorLayout: vi.fn(),
    containerStyle: {},
    editorStyle: {},
    editorProps: {},
    toolbarControlsEntering: undefined,
  }),
}));
vi.mock("../../components/ComposerToolbar", () => ({
  ComposerActionButton: () => null,
  ComposerInlineControl: () => null,
  ComposerToolbarRow: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("./ComposerAttachmentButton", () => ({ ComposerAttachmentButton: () => null }));
vi.mock("./ComposerCommandPopover", () => ({ ComposerCommandPopover: () => null }));
vi.mock("./ComposerPopoverAnchor", () => ({
  ComposerPopoverAnchor: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("./ComposerQueuedEdit", () => ({ ComposerQueuedEditAttachments: () => null }));
vi.mock("./use-composer-command-menu", () => ({
  useComposerCommandMenu: () => ({
    trigger: null,
    items: [],
    isLoading: false,
    error: null,
    onSelect: vi.fn(),
    selection: { start: 0, end: 0 },
    onSelectionChange: vi.fn(),
    skills: [],
  }),
}));
vi.mock("./useSubmitAfterNativeImages", () => ({
  useSubmitAfterNativeImages: () => ({ deferSend: () => false, pasteImages: vi.fn() }),
}));
vi.mock("./use-thread-settings-sheet-presentation", () => ({
  useThreadSettingsSheetPresentation: () => ({
    open: mocks.openModelSettings,
    dispose: vi.fn(),
    onDismissed: vi.fn(),
    onEditorFocusChange: vi.fn(),
    onStackTransitionsFinished: vi.fn(),
    keepsComposerExpanded: false,
  }),
}));
vi.mock("../voice-input/ComposerDictationControl", () => ({
  ComposerDictationCancelAction: () => null,
  ComposerDictationDraftContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  ComposerDictationError: () => null,
  ComposerDictationPrimaryAction: () => null,
  ComposerDictationStartAction: () => null,
  ComposerDictationStatus: () => null,
  ComposerDictationToolbar: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../voice-input/useVoiceInputController", () => ({
  useVoiceInputController: () => ({
    state: { phase: "idle" },
    elapsedSeconds: 0,
    audioLevels: [],
    isAvailable: false,
    blocksSubmission: false,
    start: vi.fn(),
    stop: vi.fn(),
    cancel: vi.fn(),
  }),
}));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({
    themeVariables: { "--color-composer-panel": "#111111" },
  }),
}));
vi.mock("../settings/appearance/useScaledTextRole", () => ({
  useComposerTextRole: () => ({ fontSize: 15, lineHeight: 20 }),
}));
vi.mock("../../lib/composerImageGallery", () => ({ composerImageGallery: () => [] }));
vi.mock("../../lib/composerImages", () => ({ composerStripAttachments: () => [] }));
vi.mock("../../lib/composerAttachmentUploadQueue", () => ({
  composerAttachmentUploadKey: (envId: string, id: string) => `${envId}:${id}`,
}));
vi.mock("../../lib/useUniwindTheme", () => ({
  useUniwindTheme: () => ({ "--color-foreground": "#ffffff" }),
}));
vi.mock("../../state/entities", () => ({
  useProject: () => null,
  useVisibleThreadShells: () => [],
}));
vi.mock("../../state/environments", () => ({ useMentionableEnvironments: () => [] }));
vi.mock("../../state/peerLinks", () => ({ useLinkedEnvironments: () => [] }));
vi.mock("../../state/session", () => ({ useEnvironmentScopeDenied: () => false }));
vi.mock("../../state/use-composer-drafts", () => ({
  composerContextImportsAtom: {},
  countComposerDraftAttachmentsAfterSelection: () => 0,
  getComposerDraftSnapshot: () => ({ text: "", attachments: [], context: undefined }),
  setComposerDraftText: vi.fn(),
  useComposerDraft: () => ({ text: "", attachments: [], context: undefined }),
  useComposerDraftResetGeneration: () => 0,
}));
vi.mock("../../state/composer-attachment-uploads", () => ({
  composerAttachmentUploadBlockReason: () => null,
  composerAttachmentsStillUploading: () => false,
  composerAttachmentUploadsAtom: {},
}));
vi.mock("../agent-awareness/remoteRegistration", () => ({
  armAgentAwarenessLiveActivityForLocalWork: vi.fn(),
}));
vi.mock("../development/perf-probe-hooks", () => ({ perfProbe: null }));
vi.mock("../settings/settings-navigation", () => ({
  openSettings: mocks.openSettingsPage,
}));

import { ThreadComposer } from "./ThreadComposer";

const environmentId = EnvironmentId.make("env-1");
const projectId = ProjectId.make("proj-1");
const threadId = ThreadId.make("thread-1");
const antigravityId = ProviderInstanceId.make("antigravity");

function renderComposer(
  serverConfig: ServerConfig,
  options?: { readonly onOpenProviderAccounts?: () => void },
) {
  const thread = {
    id: threadId,
    projectId,
    title: "Test thread",
    modelSelection: { instanceId: antigravityId, model: "gemini-3.1-pro" },
    pullRequests: [],
  } as unknown as EnvironmentThreadShell;

  act(() => {
    root.render(
      <ThreadComposer
        canOperateThread
        placeholder="Ask anything"
        connectionState="connected"
        environmentLabel="Local"
        selectedThread={thread}
        hasCompactableConversation={false}
        serverConfig={serverConfig}
        queueCount={0}
        activeThreadBusy={false}
        redirectsApproval={false}
        canStopThread={false}
        environmentId={environmentId}
        projectCwd="/repo"
        followUpBehavior="queue"
        canSteerActiveTurn={false}
        hidden={false}
        onChangeDraftMessage={mocks.editDraft}
        onPickDraftMedia={vi.fn(async () => {})}
        onPickDraftFiles={vi.fn(async () => {})}
        onNativePasteImages={vi.fn(async () => false)}
        onNativePasteText={mocks.uploadText}
        onRemoveDraftImage={vi.fn()}
        onStopThread={vi.fn()}
        onResumeQueue={null}
        onSendMessage={vi.fn(async () => null)}
        onShowUsageLimits={vi.fn()}
        canSwitchProvider
        {...(options?.onOpenProviderAccounts
          ? { onOpenProviderAccounts: options.onOpenProviderAccounts }
          : {})}
      />,
    );
  });
}

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  mocks.openSettingsPage.mockReset();
  mocks.openModelSettings.mockReset();
  mocks.dismissKeyboard.mockReset();
  mocks.confirm.mockClear();
  mocks.editDraft.mockClear();
  mocks.uploadText.mockClear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

it("offers the protected importer before adding a pasted private key to the draft or an attachment", () => {
  renderComposer({
    environment: { capabilities: { peerLinks: false } },
    providers: [],
    usageLimitSources: [],
  } as unknown as ServerConfig);
  const paste = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Paste SSH fixture",
  );
  expect(paste).toBeDefined();
  act(() => paste!.click());
  expect(mocks.confirm).toHaveBeenCalledWith(
    expect.objectContaining({ confirmText: "Import key" }),
  );
  expect(mocks.editDraft).not.toHaveBeenCalled();
  expect(mocks.uploadText).not.toHaveBeenCalled();
  expect(JSON.stringify(mocks.confirm.mock.calls)).not.toContain("BEGIN OPENSSH");
});

describe("ThreadComposer unauthenticated Antigravity sign-in action", () => {
  it("routes directly to Settings → Providers when Antigravity OAuth is unauthenticated", () => {
    const serverConfig = {
      environment: { capabilities: { peerLinks: false } },
      providers: [
        {
          instanceId: antigravityId,
          driver: ProviderDriverKind.make("antigravity"),
          displayName: "Antigravity",
          enabled: true,
          installed: true,
          availability: "available",
          auth: { status: "unauthenticated", type: "oauth-personal" },
          models: [],
        },
      ],
      usageLimitSources: [],
    } as unknown as ServerConfig;

    renderComposer(serverConfig);

    const button = [...container.querySelectorAll("button")].find(
      (candidate) => candidate.textContent === "Sign in to Antigravity in Settings → Providers.",
    );
    expect(button).toBeDefined();
    act(() => button!.click());
    expect(mocks.dismissKeyboard).toHaveBeenCalledTimes(1);
    expect(mocks.openSettingsPage).toHaveBeenCalledWith(
      mocks.navigation,
      "SettingsProviderAccounts",
    );
    expect(mocks.openModelSettings).not.toHaveBeenCalled();
  });

  it("shows Connect copy and calls onOpenProviderAccounts when provided for credential-based Antigravity auth", () => {
    const onOpenProviderAccounts = vi.fn();
    const serverConfig = {
      environment: { capabilities: { peerLinks: false } },
      providers: [
        {
          instanceId: antigravityId,
          driver: ProviderDriverKind.make("antigravity"),
          displayName: "Antigravity API",
          enabled: true,
          installed: true,
          availability: "available",
          auth: { status: "unauthenticated", type: "gemini-api-key" },
          models: [],
        },
      ],
      usageLimitSources: [],
    } as unknown as ServerConfig;

    renderComposer(serverConfig, { onOpenProviderAccounts });

    const button = [...container.querySelectorAll("button")].find(
      (candidate) => candidate.textContent === "Connect Antigravity API in Settings → Providers.",
    );
    expect(button).toBeDefined();
    act(() => button!.click());
    expect(onOpenProviderAccounts).toHaveBeenCalledTimes(1);
    expect(mocks.openSettingsPage).not.toHaveBeenCalled();
  });

  it("falls back to model settings when Antigravity is unavailable for a non-auth reason", () => {
    const serverConfig = {
      environment: { capabilities: { peerLinks: false } },
      providers: [
        {
          instanceId: antigravityId,
          driver: ProviderDriverKind.make("antigravity"),
          displayName: "Antigravity",
          enabled: true,
          installed: true,
          availability: "available",
          auth: { status: "authenticated", type: "oauth-personal" },
          models: [{ slug: "gemini-other", name: "Gemini Other", capabilities: null }],
        },
      ],
      usageLimitSources: [],
    } as unknown as ServerConfig;

    renderComposer(serverConfig);

    const button = [...container.querySelectorAll("button")].find(
      (candidate) => candidate.textContent === "Model unavailable. Open model settings.",
    );
    expect(button).toBeDefined();
    act(() => button!.click());
    expect(mocks.openModelSettings).toHaveBeenCalledTimes(1);
  });
});
