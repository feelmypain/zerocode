import { scopeThreadRef } from "@zerocode/client-runtime/environment";
import type { EnvironmentProject } from "@zerocode/client-runtime/state/shell";
import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@zerocode/contracts";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  startThreadTurn: vi.fn(),
  navigate: vi.fn(),
}));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useNavigate: () => mocks.navigate,
}));

vi.mock("../../state/use-orchestration-command", () => ({
  useOrchestrationCommand: () => mocks.startThreadTurn,
}));

vi.mock("../../state/entities", () => ({
  readThreadShell: () => null,
}));

import {
  clearTrackedSessionEphemeralThreads,
  listTrackedSessionEphemeralThreads,
} from "../../lib/ephemeralThreads";
import { useMultipleModelSend } from "./useMultipleModelSend";
import { render } from "../../../test/render";

function setup(): Disposable {
  return {
    [Symbol.dispose]: () => {
      clearTrackedSessionEphemeralThreads();
      mocks.startThreadTurn.mockReset();
      mocks.navigate.mockReset();
    },
  };
}

describe("useMultipleModelSend ephemeral forwarding", () => {
  it("forwards ephemeral: true and tracks each fanout thread (untracking on failure)", async () => {
    using _cleanup = setup();
    const environmentId = EnvironmentId.make("env-multi");
    const projectId = ProjectId.make("proj-multi");
    const threadId = ThreadId.make("thread-multi-draft");
    const routeThreadKey = `${environmentId}:${threadId}`;
    const project: EnvironmentProject = {
      id: projectId,
      environmentId,
      title: "Multi",
      workspaceRoot: "/work/multi",
      repositoryIdentity: null,
      defaultModelSelection: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      scripts: [],
    };
    const selectionA = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
    const selectionB = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-opus" };

    const createdThreadIds: ThreadId[] = [];
    mocks.startThreadTurn
      .mockImplementationOnce(async (call: { input: { threadId: ThreadId } }) => {
        createdThreadIds.push(call.input.threadId);
        return AsyncResult.success(undefined);
      })
      .mockImplementationOnce(async (call: { input: { threadId: ThreadId } }) => {
        createdThreadIds.push(call.input.threadId);
        return AsyncResult.failure({ _tag: "Fail", error: new Error("boom") } as never);
      });

    let sendFn!: ReturnType<typeof useMultipleModelSend>;
    function Harness() {
      sendFn = useMultipleModelSend({
        environmentId,
        routeThreadKey,
        currentRouteThreadKeyRef: { current: routeThreadKey },
        draftId: null,
        composerDraftTarget: scopeThreadRef(environmentId, threadId),
        composerRef: { current: null },
        promptRef: { current: "hello" },
        runtimeMode: "full-access",
        startFromOrigin: false,
        worktreeRepositories: undefined,
        resetLocalDispatch: () => {},
        setThreadError: () => {},
      });
      return null;
    }

    await using _screen = await render(<Harness />);
    await sendFn({
      threadId,
      project,
      branch: "main",
      selections: [selectionA, selectionB],
      targets: [
        { selection: selectionA, text: "hello" },
        { selection: selectionB, text: "hello" },
      ],
      sendSnapshot: {
        draftText: "hello",
        messageText: "hello",
        images: [],
        files: [],
        attachments: [],
        terminalContexts: [],
        persistedAttachments: [],
      } as never,
      createdAt: "2026-01-01T00:00:00.000Z",
      attachmentsPromise: Promise.resolve([]),
      usesAttachmentUploads: false,
      readFileBlockReason: () => null,
      buildOutgoingMessageContext: () => undefined,
      isCurrentSend: () => true,
      draftChangedDuringPreparation: () => false,
      ephemeral: true,
    });

    expect(mocks.startThreadTurn).toHaveBeenCalledTimes(2);
    for (const call of mocks.startThreadTurn.mock.calls) {
      expect(call[0]?.input?.bootstrap?.createThread?.ephemeral).toBe(true);
    }
    // The succeeded fanout thread stays tracked; the failed one was untracked.
    expect(listTrackedSessionEphemeralThreads()).toEqual([
      scopeThreadRef(environmentId, createdThreadIds[0]!),
    ]);
  });
});
