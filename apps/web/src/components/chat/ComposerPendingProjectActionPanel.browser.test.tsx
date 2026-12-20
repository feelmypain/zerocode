import "~/index.css";
import type { ProjectActionRequestItem } from "@zerocode/client-runtime/project-action-request";
import type { EnvironmentProject } from "@zerocode/client-runtime/state/shell";
import {
  EnvironmentId,
  NodeId,
  ProjectActionRequestError,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
  type ProjectActionRequestAnswerInput,
} from "@zerocode/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  projects: [] as Array<EnvironmentProject>,
  answer:
    vi.fn<
      (payload: {
        environmentId: EnvironmentId;
        input: ProjectActionRequestAnswerInput;
      }) => Promise<AsyncResult.AsyncResult<void, unknown>>
    >(),
}));

vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () => state.projects,
  useServerConfigs: () =>
    new Map([[EnvironmentId.make("env-1"), { scratchWorkspaceRoot: "/scratch" } as never]]),
}));

vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => state.answer) as never,
}));

import { render } from "../../../test/render";
import { ComposerBanner } from "./ComposerBanner";
import { ComposerPendingProjectActionPanel } from "./ComposerPendingProjectActionPanel";

const ENV_ID = EnvironmentId.make("env-1");
const THREAD_ID = ThreadId.make("thread-1");
const RUN_ID = RunId.make("run-1");
const NODE_ID = NodeId.make("node-1");
const NOW = DateTime.makeUnsafe("2026-06-01T12:00:00.000Z");

const PROJ_MAIN = makeProject("proj-main", "zerocode", "/workspace/zerocode");
const PROJ_API = makeProject("proj-api", "billing-api", "/workspace/billing-api");
const PROJ_WEB = makeProject("proj-web", "customer-web", "/workspace/customer-web");

function makeProject(id: string, title: string, workspaceRoot: string): EnvironmentProject {
  return {
    id: ProjectId.make(id),
    environmentId: ENV_ID,
    title,
    workspaceRoot,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
}

function makeRequest(overrides: Partial<ProjectActionRequestItem> = {}): ProjectActionRequestItem {
  return {
    id: TurnItemId.make("turn-item:project-action:1"),
    threadId: THREAD_ID,
    runId: RUN_ID,
    nodeId: NODE_ID,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    type: "project_action_request",
    status: "waiting",
    title: null,
    actionKind: "create_project",
    actionStatus: "pending",
    startedAt: NOW,
    updatedAt: NOW,
    completedAt: null,
    ...overrides,
  };
}

function setup(projects: Array<EnvironmentProject> = [PROJ_MAIN, PROJ_API, PROJ_WEB]) {
  state.projects = projects;
  state.answer.mockReset().mockResolvedValue(AsyncResult.success(undefined));
}

it("lets the user customize a subproject creation and submit approve_create", async () => {
  setup();
  const item = makeRequest({
    actionKind: "create_project",
    reason: "Spin up a companion API service under this Super Project.",
    proposedTitle: "payments-api",
    proposedAttachToThread: true,
    managedProjectsRoot: "/Users/dev/.zerocode/userdata/projects",
  });

  await using _screen = await render(
    <ComposerBanner.Root variant="info">
      <ComposerPendingProjectActionPanel environmentId={ENV_ID} requests={[item]} />
    </ComposerBanner.Root>,
  );

  await expect.element(page.getByText("Create subproject")).toBeVisible();
  await expect
    .element(page.getByText("Spin up a companion API service under this Super Project."))
    .toBeVisible();

  const nameInput = page.getByLabelText("Project name");
  await userEvent.clear(nameInput);
  await userEvent.type(nameInput, "billing-service");

  await userEvent.click(page.getByRole("button", { name: /Use a predefined folder/i }));
  const pathInput = page.getByLabelText("Workspace path");
  await userEvent.type(pathInput, "/workspace/billing-service");

  await userEvent.click(page.getByRole("button", { name: "Create & add" }));

  expect(state.answer).toHaveBeenCalledTimes(1);
  expect(state.answer).toHaveBeenCalledWith({
    environmentId: ENV_ID,
    input: {
      threadId: THREAD_ID,
      turnItemId: item.id,
      answer: {
        type: "approve_create",
        title: "billing-service",
        workspaceMode: "custom",
        workspaceRoot: "/workspace/billing-service",
        createWorkspaceRootIfMissing: true,
        attachToThread: true,
      },
    },
  });
});

it("keeps files on disk by default when confirming project deletion and opts in only when checked", async () => {
  setup();
  const item = makeRequest({
    id: TurnItemId.make("turn-item:project-action:delete"),
    actionKind: "delete_project",
    targetProjectId: PROJ_API.id,
    targetProjectTitle: PROJ_API.title,
    targetWorkspaceRoot: PROJ_API.workspaceRoot,
    targetIsManagedInThread: true,
    targetThreadCount: 2,
  });

  await using _screen = await render(
    <ComposerBanner.Root variant="warning">
      <ComposerPendingProjectActionPanel environmentId={ENV_ID} requests={[item]} />
    </ComposerBanner.Root>,
  );

  await expect.element(page.getByText("In this Super Project")).toBeVisible();
  await expect.element(page.getByText("2 threads")).toBeVisible();

  const diskCheckbox = page.getByRole("checkbox", {
    name: /Also permanently delete folder on disk/i,
  });
  await expect.element(diskCheckbox).toHaveAttribute("aria-checked", "false");

  await userEvent.click(page.getByRole("button", { name: "Delete project" }));
  expect(state.answer).toHaveBeenLastCalledWith({
    environmentId: ENV_ID,
    input: {
      threadId: THREAD_ID,
      turnItemId: item.id,
      answer: {
        type: "approve_delete",
        deleteFilesOnDisk: false,
      },
    },
  });

  await userEvent.click(diskCheckbox);
  await expect.element(diskCheckbox).toHaveAttribute("aria-checked", "true");
  await userEvent.click(page.getByRole("button", { name: "Delete project" }));
  expect(state.answer).toHaveBeenLastCalledWith({
    environmentId: ENV_ID,
    input: {
      threadId: THREAD_ID,
      turnItemId: item.id,
      answer: {
        type: "approve_delete",
        deleteFilesOnDisk: true,
      },
    },
  });
});

it("supports reorganizing projects and switching between updating the thread and creating a new Super Project", async () => {
  setup();
  const item = makeRequest({
    id: TurnItemId.make("turn-item:project-action:org"),
    actionKind: "organize_super_project",
    organizeMode: "new_thread",
    proposedTitle: "Platform Super Project",
    proposedPrimaryProjectId: PROJ_MAIN.id,
    proposedManagedProjectIds: [PROJ_API.id],
  });

  await using _screen = await render(
    <ComposerBanner.Root variant="info">
      <ComposerPendingProjectActionPanel
        environmentId={ENV_ID}
        requests={[item]}
        threadPrimaryProjectId={PROJ_MAIN.id}
      />
    </ComposerBanner.Root>,
  );

  await expect.element(page.getByText("2 selected")).toBeVisible();

  await userEvent.click(page.getByRole("checkbox", { name: /customer-web/i }));
  await expect.element(page.getByText("3 selected")).toBeVisible();

  await userEvent.click(page.getByRole("button", { name: "Create Super Project" }));

  expect(state.answer).toHaveBeenCalledWith({
    environmentId: ENV_ID,
    input: {
      threadId: THREAD_ID,
      turnItemId: item.id,
      answer: {
        type: "approve_organize",
        mode: "new_thread",
        title: "Platform Super Project",
        primaryProjectId: PROJ_MAIN.id,
        managedProjectIds: [PROJ_API.id, PROJ_WEB.id],
      },
    },
  });
});

it("reviews only real members when switching between a scratch thread and a new Super Project", async () => {
  const scratch = makeProject("scratch", "Scratch", "/scratch");
  setup([scratch, PROJ_API, PROJ_WEB]);
  const item = makeRequest({
    actionKind: "organize_super_project",
    organizeMode: "current_thread",
    proposedTitle: "Platform",
    proposedPrimaryProjectId: scratch.id,
    proposedManagedProjectIds: [PROJ_API.id],
  });
  await using _screen = await render(
    <ComposerBanner.Root variant="info">
      <ComposerPendingProjectActionPanel
        environmentId={ENV_ID}
        requests={[item]}
        threadPrimaryProjectId={scratch.id}
      />
    </ComposerBanner.Root>,
  );
  const api = page.getByRole("checkbox", { name: /billing-api/ });
  await expect.element(page.getByText("1 selected")).toBeVisible();
  await expect.element(page.getByText("Scratch")).not.toBeInTheDocument();
  await expect.element(api).toBeEnabled();
  await page.getByRole("button", { name: "Create new Super Project" }).click();
  await expect.element(api).toBeDisabled();
  await page.getByRole("checkbox", { name: /customer-web/ }).click();
  await page.getByRole("button", { name: "Create Super Project" }).click();
  expect(state.answer).toHaveBeenLastCalledWith({
    environmentId: ENV_ID,
    input: {
      threadId: THREAD_ID,
      turnItemId: item.id,
      answer: {
        type: "approve_organize",
        mode: "new_thread",
        title: "Platform",
        primaryProjectId: PROJ_API.id,
        managedProjectIds: [PROJ_WEB.id],
      },
    },
  });
  await page.getByRole("button", { name: "Update this thread" }).click();
  await expect.element(page.getByText("2 selected")).toBeVisible();
  await api.click();
  await expect.element(page.getByText("1 selected")).toBeVisible();
  await page.getByRole("button", { name: "Update Super Project" }).click();
  expect(state.answer).toHaveBeenLastCalledWith({
    environmentId: ENV_ID,
    input: {
      threadId: THREAD_ID,
      turnItemId: item.id,
      answer: {
        type: "approve_organize",
        mode: "current_thread",
        title: "Platform",
        managedProjectIds: [PROJ_WEB.id],
      },
    },
  });
});

it("declines when pressing Escape and surfaces server validation errors inline", async () => {
  setup();
  state.answer.mockResolvedValueOnce(
    AsyncResult.failure(
      Cause.fail(new ProjectActionRequestError({ reason: "workspace_conflict" })),
    ),
  );
  const item = makeRequest({
    id: TurnItemId.make("turn-item:project-action:err"),
    actionKind: "create_project",
    proposedTitle: "dupe",
    proposedAttachToThread: false,
  });

  await using _screen = await render(
    <ComposerBanner.Root variant="info">
      <ComposerPendingProjectActionPanel environmentId={ENV_ID} requests={[item]} />
    </ComposerBanner.Root>,
  );

  await userEvent.click(page.getByRole("button", { name: "Create project" }));
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent("That folder is already registered to another project.");

  state.answer.mockResolvedValueOnce(AsyncResult.success(undefined));
  await userEvent.keyboard("{Escape}");
  expect(state.answer).toHaveBeenLastCalledWith({
    environmentId: ENV_ID,
    input: {
      threadId: THREAD_ID,
      turnItemId: item.id,
      answer: { type: "decline" },
    },
  });
});
