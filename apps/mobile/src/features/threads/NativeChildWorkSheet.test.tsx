import {
  EnvironmentId,
  MessageId,
  ThreadId,
  type OrchestrationV2GetNativeChildWorkResult,
} from "@zerocode/contracts";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const queryState = vi.hoisted(() => ({
  data: undefined as OrchestrationV2GetNativeChildWorkResult | undefined,
  error: null as string | null,
  isPending: false,
  refresh: vi.fn(),
  calls: [] as Array<unknown>,
}));

vi.mock("react-native", () => ({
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
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

vi.mock("../../components/ui/AppSymbol", () => ({
  SymbolView: ({ name }: { name: string }) => <span data-symbol={name} />,
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    onPress?: () => void;
  }) => (
    <button type="button" disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../components/ui/Sheet", () => ({
  Sheet: ({ title, children }: { title: string; children?: ReactNode }) => (
    <section>
      <h1>{title}</h1>
      {children}
    </section>
  ),
}));
vi.mock("../../state/orchestration", () => ({
  orchestrationEnvironment: {
    nativeChildWork: (args: unknown) => {
      queryState.calls.push(args);
      return args;
    },
  },
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({
    data: queryState.data,
    error: queryState.error,
    isPending: queryState.isPending,
    refresh: queryState.refresh,
  }),
}));

import {
  formatNativeChildStepLabel,
  formatNativeChildStepStatus,
  formatNativeChildToolCall,
  NativeChildWorkInlineHistory,
  NativeChildWorkSheet,
  shouldShowInlineAntigravityHistory,
} from "./NativeChildWorkSheet";
import type { ThreadFeedEntry } from "../../lib/threadActivity";

const environmentId = EnvironmentId.make("env-1");
const threadId = ThreadId.make("thread-1");

const childFixture: OrchestrationV2GetNativeChildWorkResult["children"][number] = {
  conversationId: "conv-1",
  role: "Codebase Explorer",
  model: "gemini-3.1-pro",
  prompt: "Inspect the mobile feed footer",
  truncated: false,
  steps: [
    {
      index: 0,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      thinking: "Check how ThreadFeed renders ListFooterComponent first.",
      text: "Found ThreadFeed renders listFooter inside ListFooterComponent.",
      toolCalls: [
        {
          name: "read_file",
          input: JSON.stringify({ Path: "apps/mobile/src/features/threads/ThreadFeed.tsx" }),
        },
        {
          name: "run_command",
          input: JSON.stringify({ CommandLine: "vp test run", toolSummary: "Run mobile tests" }),
        },
      ],
    },
    {
      index: 1,
      type: "GENERIC",
      status: "DONE",
      thinking: null,
      text: "Read 120 lines",
      toolCalls: [],
    },
  ],
};

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  queryState.data = undefined;
  queryState.error = null;
  queryState.isPending = false;
  queryState.refresh.mockReset();
  queryState.calls.length = 0;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("NativeChildWorkSheet and NativeChildWorkInlineHistory", () => {
  it("formats protobuf step types, statuses, and tool call JSON cleanly", () => {
    expect(
      formatNativeChildStepLabel({
        type: "PLANNER_RESPONSE",
        text: "Done",
        thinking: null,
        toolCalls: [],
      }),
    ).toBe("Response");
    expect(
      formatNativeChildStepLabel({
        type: "PLANNER_RESPONSE",
        text: null,
        thinking: null,
        toolCalls: [{ name: "read_file", input: "{}" }],
      }),
    ).toBe("Tool call");
    expect(
      formatNativeChildStepLabel({
        type: "GENERIC",
        text: "output",
        thinking: null,
        toolCalls: [],
      }),
    ).toBe("Tool result");
    expect(formatNativeChildStepStatus("DONE")).toBeNull();
    expect(formatNativeChildStepStatus("CORTEX_STEP_STATUS_RUNNING")).toBe("Running");
    expect(formatNativeChildStepStatus("ERROR")).toBe("Failed");

    expect(
      formatNativeChildToolCall({
        name: "read_file",
        input: JSON.stringify({ Path: "apps/mobile/src/lib/modelOptions.ts" }),
      }),
    ).toEqual({
      title: "Read apps/mobile/src/lib/modelOptions.ts",
      detail: null,
    });
    expect(
      formatNativeChildToolCall({
        name: "run_command",
        input: JSON.stringify({ CommandLine: "vp test", toolSummary: "Unit tests" }),
      }),
    ).toEqual({
      title: "Run command",
      detail: "Unit tests",
    });
  });

  it("renders model name, clean step labels, formatted tool calls, and collapsible Thinking in NativeChildWorkSheet", () => {
    queryState.data = { children: [childFixture] };

    act(() => {
      root.render(
        <NativeChildWorkSheet
          environmentId={environmentId}
          threadId={threadId}
          onClose={vi.fn()}
        />,
      );
    });

    expect(container.textContent).toContain("Codebase Explorer");
    expect(container.textContent).toContain("Gemini 3.1 Pro");
    expect(container.textContent).toContain("Inspect the mobile feed footer");
    expect(container.textContent).toContain("Response");
    expect(container.textContent).toContain("Tool result");
    expect(container.textContent).not.toContain("Planner response");
    expect(container.textContent).not.toContain("Generic");
    expect(container.textContent).toContain("Read apps/mobile/src/features/threads/ThreadFeed.tsx");
    expect(container.textContent).not.toContain('{"Path"');
    expect(container.textContent).toContain(
      "Found ThreadFeed renders listFooter inside ListFooterComponent.",
    );

    // Thinking starts collapsed and expands on press.
    expect(container.textContent).toContain("Thinking");
    expect(container.textContent).not.toContain(childFixture.steps![0]!.thinking!);
    const thinkingButton = container.querySelector('button[aria-label="Thinking"]');
    expect(thinkingButton).not.toBeNull();
    act(() => (thinkingButton as HTMLButtonElement).click());
    expect(container.textContent).toContain(childFixture.steps![0]!.thinking!);
  });

  it("renders NativeChildWorkInlineHistory inline when children exist and returns null when empty", () => {
    queryState.data = { children: [childFixture] };

    act(() => {
      root.render(
        <NativeChildWorkInlineHistory environmentId={environmentId} threadId={threadId} />,
      );
    });

    expect(container.textContent).toContain("Subagent work");
    expect(container.textContent).toContain("Codebase Explorer");
    expect(container.textContent).toContain("Gemini 3.1 Pro");

    const refreshButton = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Refresh",
    );
    expect(refreshButton).toBeDefined();
    act(() => refreshButton!.click());
    expect(queryState.refresh).toHaveBeenCalledTimes(1);

    queryState.data = { children: [] };
    act(() => {
      root.render(
        <NativeChildWorkInlineHistory environmentId={environmentId} threadId={threadId} />,
      );
    });
    expect(container.innerHTML).toBe("");
  });

  it("shows loading and error states in NativeChildWorkInlineHistory", () => {
    act(() => {
      root.render(
        <NativeChildWorkInlineHistory environmentId={environmentId} threadId={threadId} />,
      );
    });
    expect(container.textContent).toContain("Loading…");

    queryState.error = "Failed to load subagent work";
    act(() => {
      root.render(
        <NativeChildWorkInlineHistory environmentId={environmentId} threadId={threadId} />,
      );
    });
    expect(container.textContent).toContain("Failed to load subagent work");
  });

  it("decides when a legacy Antigravity provider-native child thread shows inline history", async () => {
    // Verify the exact feed predicate matching Web's ChatView inline history rule.
    const userOnlyFeed: ReadonlyArray<ThreadFeedEntry> = [
      {
        type: "message",
        id: "msg-1",
        createdAt: "2026-06-20T00:00:00.000Z",
        message: {
          id: MessageId.make("msg-1"),
          role: "user",
          text: "Inspect the mobile feed footer",
          attachments: [],
          runId: null,
          streaming: false,
          visibility: "local",
          sourceThreadId: threadId,
          createdAt: "2026-06-20T00:00:00.000Z",
          updatedAt: "2026-06-20T00:00:00.000Z",
        },
      },
    ];
    const withAssistantFeed: ReadonlyArray<ThreadFeedEntry> = [
      ...userOnlyFeed,
      {
        type: "message",
        id: "msg-2",
        createdAt: "2026-06-20T00:00:01.000Z",
        message: {
          id: MessageId.make("msg-2"),
          role: "assistant",
          text: "Streamed answer",
          attachments: [],
          runId: null,
          streaming: false,
          visibility: "local",
          sourceThreadId: threadId,
          createdAt: "2026-06-20T00:00:01.000Z",
          updatedAt: "2026-06-20T00:00:01.000Z",
        },
      },
    ];
    expect(
      shouldShowInlineAntigravityHistory({
        isDraft: false,
        contentReady: true,
        isProviderSubagent: true,
        providerDriver: "antigravity",
        hasServerDetail: true,
        feed: userOnlyFeed,
      }),
    ).toBe(true);
    expect(
      shouldShowInlineAntigravityHistory({
        isDraft: false,
        contentReady: true,
        isProviderSubagent: true,
        providerDriver: "antigravity",
        hasServerDetail: true,
        feed: withAssistantFeed,
      }),
    ).toBe(false);
    expect(
      shouldShowInlineAntigravityHistory({
        isDraft: false,
        contentReady: true,
        isProviderSubagent: true,
        providerDriver: "codex",
        hasServerDetail: true,
        feed: userOnlyFeed,
      }),
    ).toBe(false);
    expect(
      shouldShowInlineAntigravityHistory({
        isDraft: false,
        contentReady: true,
        isProviderSubagent: false,
        providerDriver: "antigravity",
        hasServerDetail: true,
        feed: userOnlyFeed,
      }),
    ).toBe(false);
    expect(
      shouldShowInlineAntigravityHistory({
        isDraft: true,
        contentReady: true,
        isProviderSubagent: true,
        providerDriver: "antigravity",
        hasServerDetail: true,
        feed: userOnlyFeed,
      }),
    ).toBe(false);
  });
});
