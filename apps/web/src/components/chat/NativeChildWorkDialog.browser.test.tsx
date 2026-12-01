import "~/index.css";
import { EnvironmentId, ThreadId } from "@zerocode/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";

const state = vi.hoisted(() => ({
  query: {
    data: null as unknown,
    dataUpdatedAt: 0,
    error: null as string | null,
    failure: null as unknown,
    isPending: false,
    isSuccess: false,
    refresh: vi.fn(),
  },
  nativeChildWorkArgs: [] as Array<unknown>,
}));

vi.mock(import("../../state/orchestration"), () => ({
  orchestrationEnvironment: {
    nativeChildWork: (args: unknown) => {
      state.nativeChildWorkArgs.push(args);
      return { args };
    },
  } as never,
}));

vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => ({ ...state.query })) as never,
}));

import { NativeChildWorkDialog, NativeChildWorkInlineHistory } from "./NativeChildWorkDialog";

const environmentId = EnvironmentId.make("env-1");
const threadId = ThreadId.make("thread-1");

const childFixture = {
  conversationId: "conv-1",
  role: "Codebase Explorer",
  model: "gemini-3-pro",
  prompt: "Inspect the timeline footer rendering",
  truncated: false,
  steps: [
    {
      index: 0,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      thinking: "Check MessagesTimeline footer prop forwarding first.",
      text: "Found **MessagesTimeline** renders footer inside `TimelineListFooter`.",
      toolCalls: [
        {
          name: "view_file",
          input: JSON.stringify({
            AbsolutePath: "apps/web/src/components/chat/MessagesTimeline.tsx",
            StartLine: 1,
          }),
        },
      ],
    },
    {
      index: 1,
      type: "GENERIC",
      status: "DONE",
      thinking: null,
      text: "Tool output payload",
      toolCalls: [],
    },
  ],
};

function setup() {
  state.nativeChildWorkArgs.length = 0;
  state.query.refresh.mockReset();
  state.query.data = null;
  state.query.error = null;
  state.query.isPending = false;
  state.query.isSuccess = false;
}

it("opens NativeChildWorkDialog on button click and renders formatted role, model, step labels, collapsible tool calls, Thinking, and Markdown text", async () => {
  setup();
  state.query.data = { children: [childFixture] };
  state.query.isSuccess = true;

  await using screen = await render(
    <NativeChildWorkDialog environmentId={environmentId} threadId={threadId} />,
  );

  expect(state.nativeChildWorkArgs).toEqual([]);
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();

  await screen.getByRole("button", { name: "Subagent work", exact: true }).click();

  const dialog = page.getByRole("dialog");
  await expect.element(dialog).toBeVisible();
  expect(state.nativeChildWorkArgs).toEqual([{ environmentId, input: { threadId } }]);
  await expect
    .element(dialog.getByRole("heading", { name: childFixture.role, exact: true }))
    .toBeVisible();
  await expect.element(dialog.getByText("Gemini 3 Pro", { exact: true })).toBeVisible();
  await expect.element(dialog.getByText(childFixture.prompt, { exact: true })).toBeVisible();
  await expect.element(dialog.getByText("Assistant", { exact: true })).toBeVisible();
  await expect.element(dialog.getByText("Tool output", { exact: true })).toBeVisible();
  await expect.element(dialog.getByText("Planner response")).not.toBeInTheDocument();
  await expect.element(dialog.getByText("Generic")).not.toBeInTheDocument();

  const toolSummary = dialog.getByText("Read apps/web/src/components/chat/MessagesTimeline.tsx", {
    exact: true,
  });
  await expect.element(toolSummary).toBeVisible();
  await expect.element(dialog.getByText("StartLine")).not.toBeVisible();
  await toolSummary.click();
  await expect.element(dialog.getByText("StartLine")).toBeVisible();

  await expect.element(dialog.getByText("TimelineListFooter")).toBeVisible();
  expect(dialog.element().querySelector("strong")?.textContent).toBe("MessagesTimeline");

  const thinkingSummary = dialog.getByText("Thinking", { exact: true });
  await expect.element(thinkingSummary).toBeVisible();
  await expect.element(dialog.getByText(childFixture.steps[0]!.thinking!)).not.toBeVisible();

  await thinkingSummary.click();
  await expect.element(dialog.getByText(childFixture.steps[0]!.thinking!)).toBeVisible();
});

it("renders NativeChildWorkInlineHistory inline when children exist and renders nothing when empty", async () => {
  setup();
  state.query.data = { children: [childFixture] };
  state.query.isSuccess = true;

  await using screen = await render(
    <NativeChildWorkInlineHistory environmentId={environmentId} threadId={threadId} />,
  );

  expect(state.nativeChildWorkArgs).toEqual([{ environmentId, input: { threadId } }]);
  await expect.element(screen.getByText("Subagent work", { exact: true })).toBeVisible();
  await expect
    .element(screen.getByRole("heading", { name: childFixture.role, exact: true }))
    .toBeVisible();
  await expect.element(screen.getByText("Gemini 3 Pro", { exact: true })).toBeVisible();
  await expect.element(screen.getByText(childFixture.prompt, { exact: true })).toBeVisible();
  await expect
    .element(
      screen.getByText("Read apps/web/src/components/chat/MessagesTimeline.tsx", { exact: true }),
    )
    .toBeVisible();
  await expect.element(screen.getByText("TimelineListFooter")).toBeVisible();

  const thinkingSummary = screen.getByText("Thinking", { exact: true });
  await expect.element(screen.getByText(childFixture.steps[0]!.thinking!)).not.toBeVisible();
  await thinkingSummary.click();
  await expect.element(screen.getByText(childFixture.steps[0]!.thinking!)).toBeVisible();

  await screen.getByRole("button", { name: "Refresh", exact: true }).click();
  expect(state.query.refresh).toHaveBeenCalledTimes(1);

  state.query.data = { children: [] };
  await screen.rerender(
    <NativeChildWorkInlineHistory environmentId={environmentId} threadId={threadId} />,
  );
  await expect.element(screen.getByText("Subagent work")).not.toBeInTheDocument();
  expect(screen.container.innerHTML).toBe("");
});

it("shows loading and error states in NativeChildWorkInlineHistory", async () => {
  setup();
  await using screen = await render(
    <NativeChildWorkInlineHistory environmentId={environmentId} threadId={threadId} />,
  );

  await expect.element(screen.getByText("Loading…", { exact: true })).toBeVisible();

  state.query.error = "Failed to load subagent history";
  await screen.rerender(
    <NativeChildWorkInlineHistory environmentId={environmentId} threadId={threadId} />,
  );
  await expect
    .element(screen.getByText("Failed to load subagent history", { exact: true }))
    .toBeVisible();
});
