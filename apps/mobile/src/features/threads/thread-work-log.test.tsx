import {
  EnvironmentId,
  NodeId,
  PlanId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2TurnItem,
} from "@zerocode/contracts";
import * as DateTime from "effect/DateTime";
import { Atom } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  openLinkedThread: vi.fn(),
}));

vi.mock("react-native", () => ({
  Animated: {
    View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    timing: () => ({ start: vi.fn(), stop: vi.fn() }),
    loop: () => ({ start: vi.fn(), stop: vi.fn() }),
    sequence: () => ({ start: vi.fn(), stop: vi.fn() }),
  },
  Pressable: ({
    children,
    onPress,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    accessibilityLabel?: string;
  }) => (
    <button type="button" aria-label={accessibilityLabel} onClick={onPress}>
      {children}
    </button>
  ),
  ScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  StyleSheet: {
    absoluteFill: {},
    create: <T extends Record<string, unknown>>(styles: T) => styles,
  },
  Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  View: ({
    children,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    accessibilityLabel?: string;
  }) => <div aria-label={accessibilityLabel}>{children}</div>,
  useAnimatedValue: () => ({ setValue: vi.fn() }),
}));

vi.mock("react-native-reanimated", () => ({
  default: {
    View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    ScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  },
  FadeIn: { duration: () => ({}) },
  FadeOut: { duration: () => ({}) },
  LinearTransition: { duration: () => ({}) },
  ReduceMotion: { System: "system" },
  useAnimatedScrollHandler: () => vi.fn(),
  useAnimatedStyle: () => ({}),
  useSharedValue: (value: number) => ({ value, set: vi.fn() }),
  withTiming: (value: number) => value,
}));

vi.mock("react-native-svg", () => ({
  default: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Defs: () => null,
  LinearGradient: () => null,
  Rect: () => null,
  Stop: () => null,
}));

vi.mock("expo-haptics", () => ({ selectionAsync: vi.fn() }));
vi.mock("expo-image", () => ({ Image: () => null }));
vi.mock("@legendapp/list/reanimated", () => ({ AnimatedLegendList: () => null }));
vi.mock("@react-navigation/native", () => ({
  useIsFocused: () => true,
  useNavigation: () => ({ navigate: mocks.navigate }),
}));

vi.mock("../../components/ProviderIcon", () => ({ ProviderIcon: () => null }));
vi.mock("../../components/ZeroCodeWordmark", () => ({ ZeroCodeWordmark: () => null }));
vi.mock("./BrowserAppIcon", () => ({ BrowserAppIcon: () => null }));
vi.mock("../../components/ui/AppSymbol", () => ({
  SymbolView: ({ name }: { name: unknown }) => (
    <span data-symbol={typeof name === "string" ? name : JSON.stringify(name)} />
  ),
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({ label, onPress }: { label: string; onPress?: () => void }) => (
    <button type="button" onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("./thread-subagent-group", () => ({ ThreadSubagentGroup: () => null }));
vi.mock("./ProposedPlanCard", () => ({ ProposedPlanCard: () => null }));
vi.mock("./QuestionAnswerHistory", () => ({ QuestionAnswerHistory: () => null }));
vi.mock("./McpSignInSheet", () => ({ McpSignInSheet: () => null }));
vi.mock("./thread-command-output", () => ({
  ThreadCommandOutput: () => null,
  useCommandOutputStreaming: () => false,
}));
vi.mock("./markdownCodeHighlightState", () => ({ useMarkdownCodeHighlight: () => null }));
vi.mock("../../lib/highlights", () => ({
  highlightCommand: () => null,
  withTokenStarts: (lines: unknown) => lines,
}));
vi.mock("../../lib/appState", () => ({
  useAppActive: () => true,
  useReduceMotionEnabled: () => false,
}));
vi.mock("../../lib/openExternalUrl", () => ({ tryOpenExternalUrl: vi.fn() }));
vi.mock("../../state/queries", () => ({
  useTurnItemDetail: () => ({ data: null, error: null, isPending: false }),
}));
vi.mock("../../state/assets", () => ({ useAssetUrl: () => null }));
vi.mock("../../state/threads", () => ({
  environmentThreadDetails: { threadAtom: () => Atom.make(null) },
  threadEnvironment: {
    mcpSignInStart: { permissionAtom: () => Atom.make(false) },
    mcpSignedInAtom: () => Atom.make(false),
    retryWorkspacePreparation: {},
  },
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../../components/ui/FilePreviewGallery", () => ({
  FilePreviewGallery: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("./ThreadMarkdownImage", () => ({ ThreadMarkdownImage: () => null }));
vi.mock("./useOpenLinkedThread", () => ({ useOpenLinkedThread: () => mocks.openLinkedThread }));

import { buildThreadFeed, type ThreadFeedActivity } from "../../lib/threadActivity";
import { createThreadFeedInteractionStore } from "./thread-feed-interaction-store";
import { ThreadWorkLog } from "./thread-work-log";

const environmentId = EnvironmentId.make("env-1");
const threadId = ThreadId.make("thread-1");
const runId = RunId.make("run-1");

function projected(item: OrchestrationV2TurnItem): OrchestrationV2ProjectedTurnItem {
  return {
    visibility: "local",
    sourceThreadId: threadId,
    sourceItemId: item.id,
    position: item.ordinal,
    item,
  };
}

function baseFields(id: string) {
  const now = DateTime.makeUnsafe("2026-06-20T00:00:02.000Z");
  return {
    id: TurnItemId.make(id),
    threadId,
    runId,
    nodeId: NodeId.make("node-1"),
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed" as const,
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
  };
}

function buildActivity(item: OrchestrationV2TurnItem): ThreadFeedActivity {
  const activities = buildThreadFeed([projected(item)]).flatMap((entry) =>
    entry.type === "activity-group" ? entry.activities : [],
  );
  return activities[0]!;
}

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  mocks.navigate.mockReset();
  mocks.openLinkedThread.mockReset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function renderWorkLog(
  activity: ThreadFeedActivity,
  options?: { readonly expanded?: boolean; readonly workspaceRoot?: string },
) {
  const store = createThreadFeedInteractionStore();
  if (options?.expanded) {
    store.toggleWorkRow(activity.id);
  }
  act(() => {
    root.render(
      <ThreadWorkLog
        activities={[activity]}
        anchorKey={activity.id}
        environmentId={environmentId}
        workspaceRoot={options?.workspaceRoot}
        interactionStore={store}
        rowSizing={{ estimatedRowHeight: 32, fixedRowHeight: 32, textSizeKey: "14:1" }}
        scrollPositions={new Map()}
        iconSubtleColor="#888"
        edgeFadeColor="#000"
        themeAppearance="dark"
        onCopyRow={vi.fn()}
        onToggleRow={vi.fn()}
        renderImage={() => null}
        renderReasoning={(text) => <span>{text}</span>}
        onPressPreview={vi.fn()}
      />,
    );
  });
}

describe("ThreadWorkLog Antigravity todo_list and file_change expansion", () => {
  it("renders expanded todo_list rows as a structured checklist with status indicators", () => {
    const item: OrchestrationV2TurnItem = {
      ...baseFields("todo-1"),
      type: "todo_list",
      planId: PlanId.make("plan-1"),
      explanation: "Checking mobile parity fixes",
      steps: [
        { id: "s1", text: "Fix model options", status: "completed" },
        { id: "s2", text: "Render checklist rows", status: "running" },
        { id: "s3", text: "Verify lint and tests", status: "pending" },
      ],
    };
    const activity = buildActivity(item);
    renderWorkLog(activity, { expanded: true });

    expect(container.textContent).toContain("Tasks 1/3 · Render checklist rows");
    expect(container.textContent).toContain("Checking mobile parity fixes");
    expect(container.textContent).toContain("Fix model options");
    expect(container.textContent).toContain("Render checklist rows");
    expect(container.textContent).toContain("Verify lint and tests");
    expect(container.textContent).not.toContain('"sourceThreadId"');
    expect(container.querySelector('[data-symbol="checkmark.circle.fill"]')).not.toBeNull();
    expect(container.querySelector('[data-symbol="circle.inset.filled"]')).not.toBeNull();
    expect(container.querySelector('[data-symbol="circle"]')).not.toBeNull();
  });

  it("renders expanded file_change rows cleanly with paths, counts, diff preview, and Open file action instead of raw JSON", () => {
    const item: OrchestrationV2TurnItem = {
      ...baseFields("file-change-1"),
      type: "file_change",
      fileName: "/repo/apps/mobile/src/lib/modelOptions.ts",
      additions: 14,
      deletions: 3,
      diffStr: "@@ -1,2 +1,3 @@\n-const oldValue = false;\n+const newValue = true;\n",
      changes: [
        { operation: "update", path: "/repo/apps/mobile/src/lib/modelOptions.ts" },
        {
          operation: "rename",
          oldPath: "/repo/apps/mobile/src/lib/old.ts",
          path: "/repo/apps/mobile/src/lib/new.ts",
        },
      ],
    };
    const activity = buildActivity(item);
    renderWorkLog(activity, { expanded: true, workspaceRoot: "/repo" });

    expect(container.textContent).toContain("apps/mobile/src/lib/modelOptions.ts");
    expect(container.textContent).toContain("+14");
    expect(container.textContent).toContain("-3");
    expect(container.textContent).toContain(
      "rename apps/mobile/src/lib/old.ts → apps/mobile/src/lib/new.ts",
    );
    expect(container.textContent).toContain("+const newValue = true;");
    expect(container.textContent).not.toContain('"visibility"');
    expect(container.textContent).not.toContain('"sourceThreadId"');
    expect(container.textContent).not.toContain('"sourceItemId"');

    const openFileButton = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Open file",
    );
    expect(openFileButton).toBeDefined();
    act(() => openFileButton!.click());
    expect(mocks.navigate).toHaveBeenCalledWith("ThreadFile", {
      environmentId: "env-1",
      threadId: "thread-1",
      path: ["apps", "mobile", "src", "lib", "modelOptions.ts"],
    });
  });

  it("renders failed file_change error text cleanly without dumping internal JSON or offering Open file", () => {
    const item: OrchestrationV2TurnItem = {
      ...baseFields("file-change-failed"),
      type: "file_change",
      status: "failed",
      fileName: "src/missing.ts",
      diffStr: "Target string not found in src/missing.ts",
    };
    const activity = buildActivity(item);
    renderWorkLog(activity, { expanded: true, workspaceRoot: "/repo" });

    expect(container.textContent).toContain("src/missing.ts");
    expect(container.textContent).toContain("Target string not found in src/missing.ts");
    expect(container.textContent).not.toContain('"visibility"');
    expect(container.textContent).not.toContain('"sourceThreadId"');
    expect(
      [...container.querySelectorAll("button")].some(
        (button) => button.textContent === "Open file",
      ),
    ).toBe(false);
  });
});
