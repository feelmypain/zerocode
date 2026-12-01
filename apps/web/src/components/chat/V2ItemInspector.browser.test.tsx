import "~/index.css";
import {
  EnvironmentId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ProjectedTurnItem,
} from "@zerocode/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { V2ItemInspector } from "./V2ItemInspector";

const environmentId = EnvironmentId.make("env-1");
const threadId = ThreadId.make("thread-1");

function fileChangeProjectedItem(diffAvailable?: boolean): OrchestrationV2ProjectedTurnItem {
  const itemId = TurnItemId.make("file-change-1");
  return {
    position: 0,
    visibility: "local",
    sourceThreadId: threadId,
    sourceItemId: itemId,
    item: {
      id: itemId,
      threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed",
      title: null,
      startedAt: null,
      completedAt: null,
      updatedAt: DateTime.makeUnsafe("2026-10-01T00:00:00Z"),
      type: "file_change",
      fileName: "/workspace/src/app.ts",
      ...(diffAvailable === undefined ? {} : { diffAvailable }),
    },
  };
}

it("hides Open diff when diffAvailable is false and shows it when true or omitted", async () => {
  const onOpenToolDiff = vi.fn();

  await using screen = await render(
    <V2ItemInspector
      projectedItem={fileChangeProjectedItem(false)}
      environmentId={environmentId}
      workspaceRoot="/workspace"
      onOpenToolDiff={onOpenToolDiff}
    />,
  );

  await expect.element(screen.getByText("workspace/src/app.ts", { exact: true })).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Open diff", exact: true }))
    .not.toBeInTheDocument();

  await screen.rerender(
    <V2ItemInspector
      projectedItem={fileChangeProjectedItem(true)}
      environmentId={environmentId}
      workspaceRoot="/workspace"
      onOpenToolDiff={onOpenToolDiff}
    />,
  );
  await expect
    .element(screen.getByRole("button", { name: "Open diff", exact: true }))
    .toBeVisible();

  await screen.rerender(
    <V2ItemInspector
      projectedItem={fileChangeProjectedItem(undefined)}
      environmentId={environmentId}
      workspaceRoot="/workspace"
      onOpenToolDiff={onOpenToolDiff}
    />,
  );
  await expect
    .element(screen.getByRole("button", { name: "Open diff", exact: true }))
    .toBeVisible();
});
