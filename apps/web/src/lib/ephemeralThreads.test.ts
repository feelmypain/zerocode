import { EPHEMERAL_THREADS_CLEANUP_PATH, EnvironmentId, ThreadId } from "@zerocode/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("@zerocode/client-runtime/state/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@zerocode/client-runtime/state/runtime")>()),
  runAtomCommand: vi.fn(),
}));

vi.mock("../state/entities", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../state/entities")>()),
  readThreadShell: vi.fn(),
}));

vi.mock("../state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../state/session")>()),
  readPreparedConnection: vi.fn(),
}));

vi.mock("../state/threads", () => ({
  threadEnvironment: { delete: { tag: "thread.delete" } },
}));

import { runAtomCommand } from "@zerocode/client-runtime/state/runtime";
import { useComposerDraftStore } from "../composerDraftStore";
import { useDiffPanelStore } from "../diffPanelStore";
import { useRightPanelStore } from "../rightPanelStore";
import { readThreadShell } from "../state/entities";
import { readPreparedConnection } from "../state/session";
import { useTerminalUiStateStore } from "../terminalUiStateStore";
import {
  clearTrackedSessionEphemeralThreads,
  deleteSessionEphemeralThreadOnLeave,
  flushPendingEphemeralLeaveDeletion,
  flushSessionEphemeralThreadsCleanup,
  isPendingEphemeralLeaveDeletion,
  isTrackedSessionEphemeralThread,
  listTrackedSessionEphemeralThreads,
  markSessionEphemeralThreadKept,
  trackSessionEphemeralThread,
  unmarkSessionEphemeralThreadKept,
  untrackSessionEphemeralThread,
} from "./ephemeralThreads";

const ENV_ID = EnvironmentId.make("env:ephemeral-test");
const THREAD_A = ThreadId.make("thread:ephemeral-a");
const THREAD_B = ThreadId.make("thread:ephemeral-b");
const THREAD_KEPT = ThreadId.make("thread:ephemeral-kept");

const flushMicrotasks = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

describe("ephemeralThreads exit cleanup", () => {
  afterEach(() => {
    clearTrackedSessionEphemeralThreads();
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  it("sends keepalive cleanup for still-ephemeral tracked threads and untracks once confirmed", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 204 }));
    vi.mocked(readPreparedConnection).mockReturnValue({
      httpBaseUrl: "http://127.0.0.1:3773",
      httpAuthorization: { _tag: "Bearer", token: "secret-token" },
    } as never);
    vi.mocked(readThreadShell).mockImplementation(({ threadId }) => {
      if (threadId === THREAD_KEPT) return { id: threadId, ephemeral: false } as never;
      return { id: threadId, ephemeral: true } as never;
    });

    trackSessionEphemeralThread({ environmentId: ENV_ID, threadId: THREAD_A });
    trackSessionEphemeralThread({ environmentId: ENV_ID, threadId: THREAD_B });
    trackSessionEphemeralThread({ environmentId: ENV_ID, threadId: THREAD_KEPT });
    untrackSessionEphemeralThread({ environmentId: ENV_ID, threadId: THREAD_B });

    flushSessionEphemeralThreadsCleanup();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(url).toBe(`http://127.0.0.1:3773${EPHEMERAL_THREADS_CLEANUP_PATH}`);
    expect(init).toMatchObject({
      method: "POST",
      keepalive: true,
      headers: {
        "content-type": "application/json",
        authorization: "Bearer secret-token",
      },
      body: JSON.stringify({ threadIds: [THREAD_A] }),
    });

    await flushMicrotasks();
    expect(listTrackedSessionEphemeralThreads()).toEqual([]);
  });

  it("keeps threads tracked when pagehide cleanup returns a non-ok HTTP status", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("error", { status: 500 }));
    vi.mocked(readPreparedConnection).mockReturnValue({
      httpBaseUrl: "http://127.0.0.1:3773",
      httpAuthorization: { _tag: "Bearer", token: "secret-token" },
    } as never);
    vi.mocked(readThreadShell).mockReturnValue({ id: THREAD_A, ephemeral: true } as never);

    const refA = { environmentId: ENV_ID, threadId: THREAD_A };
    trackSessionEphemeralThread(refA);
    flushSessionEphemeralThreadsCleanup();

    await flushMicrotasks();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(isTrackedSessionEphemeralThread(refA)).toBe(true);
  });

  it("uses credentialed keepalive fetch for cookie-authenticated environments", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 204 }));
    vi.mocked(readPreparedConnection).mockReturnValue({
      httpBaseUrl: "https://zerocode.local",
      httpAuthorization: null,
    } as never);
    vi.mocked(readThreadShell).mockReturnValue({ id: THREAD_A, ephemeral: true } as never);

    trackSessionEphemeralThread({ environmentId: ENV_ID, threadId: THREAD_A });
    flushSessionEphemeralThreadsCleanup();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(url).toBe(`https://zerocode.local${EPHEMERAL_THREADS_CLEANUP_PATH}`);
    expect(init).toMatchObject({
      method: "POST",
      keepalive: true,
      credentials: "include",
    });

    await flushMicrotasks();
    expect(listTrackedSessionEphemeralThreads()).toEqual([]);
  });

  it("chunks cleanup requests into batches of at most 256 thread ids", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => new Response(null, { status: 204 }));
    vi.mocked(readPreparedConnection).mockReturnValue({
      httpBaseUrl: "http://127.0.0.1:3773",
      httpAuthorization: { _tag: "Bearer", token: "secret-token" },
    } as never);
    vi.mocked(readThreadShell).mockReturnValue({ id: THREAD_A, ephemeral: true } as never);

    for (let index = 0; index < 260; index += 1) {
      trackSessionEphemeralThread({
        environmentId: ENV_ID,
        threadId: ThreadId.make(`thread:ephemeral-${index}`),
      });
    }

    flushSessionEphemeralThreadsCleanup();

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const firstBody = JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body)) as {
      threadIds: string[];
    };
    const secondBody = JSON.parse(String(fetchSpy.mock.calls[1]?.[1]?.body)) as {
      threadIds: string[];
    };
    expect(firstBody.threadIds).toHaveLength(256);
    expect(secondBody.threadIds).toHaveLength(4);

    await flushMicrotasks();
    expect(listTrackedSessionEphemeralThreads()).toEqual([]);
  });

  it("prefers authenticated WS RPC delete on leave, cleans up client state, and untracks only on success", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 204 }));
    let resolveRpc!: (value: { _tag: "Success" }) => void;
    vi.mocked(runAtomCommand).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRpc = resolve as (value: { _tag: "Success" }) => void;
        }) as never,
    );
    vi.mocked(readPreparedConnection).mockReturnValue({
      httpBaseUrl: "http://127.0.0.1:3773",
      httpAuthorization: { _tag: "Bearer", token: "secret-token" },
    } as never);
    vi.mocked(readThreadShell).mockReturnValue({ id: THREAD_A, ephemeral: true } as never);

    const refA = { environmentId: ENV_ID, threadId: THREAD_A };
    useComposerDraftStore.getState().setPrompt(refA, "unsent follow-up");
    useTerminalUiStateStore.getState().setTerminalOpen(refA, true);
    useRightPanelStore.getState().open(refA, "diff");
    useDiffPanelStore.getState().selectGitScope(refA, "unstaged");
    trackSessionEphemeralThread(refA);

    deleteSessionEphemeralThreadOnLeave(refA);

    // Still tracked and pending until server confirms deletion.
    expect(isTrackedSessionEphemeralThread(refA)).toBe(true);
    expect(isPendingEphemeralLeaveDeletion(refA)).toBe(true);
    expect(runAtomCommand).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { environmentId: ENV_ID, input: { threadId: THREAD_A } },
      { reportFailure: false, reportDefect: false },
    );
    expect(fetchSpy).not.toHaveBeenCalled();

    // Client-side thread state is cleared immediately on leave.
    expect(useComposerDraftStore.getState().getComposerDraft(refA)).toBeNull();
    expect(
      useTerminalUiStateStore.getState().terminalUiStateByThreadKey[`${ENV_ID}:${THREAD_A}`],
    ).toBeUndefined();
    expect(useRightPanelStore.getState().byThreadKey[`${ENV_ID}:${THREAD_A}`]).toBeUndefined();
    expect(useDiffPanelStore.getState().byThreadKey[`${ENV_ID}:${THREAD_A}`]).toBeUndefined();

    resolveRpc({ _tag: "Success" });
    await flushMicrotasks();

    expect(isTrackedSessionEphemeralThread(refA)).toBe(false);
    expect(isPendingEphemeralLeaveDeletion(refA)).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("falls back to HTTP cleanup when WS delete fails and retains tracking if HTTP also fails", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("server error", { status: 500 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.mocked(runAtomCommand).mockResolvedValue({ _tag: "Failure" } as never);
    vi.mocked(readPreparedConnection).mockReturnValue({
      httpBaseUrl: "http://127.0.0.1:3773",
      httpAuthorization: { _tag: "Bearer", token: "secret-token" },
    } as never);
    vi.mocked(readThreadShell).mockReturnValue({ id: THREAD_A, ephemeral: true } as never);

    const refA = { environmentId: ENV_ID, threadId: THREAD_A };
    trackSessionEphemeralThread(refA);
    deleteSessionEphemeralThreadOnLeave(refA);
    await flushMicrotasks();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(isTrackedSessionEphemeralThread(refA)).toBe(true);
    expect(isPendingEphemeralLeaveDeletion(refA)).toBe(true);

    // Retry via pagehide succeeds and untracks.
    flushSessionEphemeralThreadsCleanup();
    await flushMicrotasks();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(isTrackedSessionEphemeralThread(refA)).toBe(false);
  });

  it("does not delete a thread marked kept before server metadata echoes ephemeral: false", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 204 }));
    vi.mocked(runAtomCommand).mockResolvedValue({ _tag: "Success" } as never);
    vi.mocked(readPreparedConnection).mockReturnValue({
      httpBaseUrl: "http://127.0.0.1:3773",
      httpAuthorization: { _tag: "Bearer", token: "secret-token" },
    } as never);
    // Server shell still reports ephemeral: true while updateMetadata is in flight.
    vi.mocked(readThreadShell).mockReturnValue({ id: THREAD_KEPT, ephemeral: true } as never);

    const ref = { environmentId: ENV_ID, threadId: THREAD_KEPT };
    trackSessionEphemeralThread(ref);
    markSessionEphemeralThreadKept(ref);

    deleteSessionEphemeralThreadOnLeave(ref);
    flushSessionEphemeralThreadsCleanup();
    await flushMicrotasks();
    expect(runAtomCommand).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();

    // Reverting after a failed keep-chat RPC restores leave deletion.
    unmarkSessionEphemeralThreadKept(ref);
    trackSessionEphemeralThread(ref);
    deleteSessionEphemeralThreadOnLeave(ref);
    await flushMicrotasks();
    expect(runAtomCommand).toHaveBeenCalledTimes(1);
  });

  it("keeps pending leave deletion active during in-flight thread creation and flushes once creation finishes", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 204 }));
    vi.mocked(runAtomCommand)
      .mockResolvedValueOnce({ _tag: "Failure" } as never)
      .mockResolvedValueOnce({ _tag: "Success" } as never);
    vi.mocked(readPreparedConnection).mockReturnValue({
      httpBaseUrl: "http://127.0.0.1:3773",
      httpAuthorization: { _tag: "Bearer", token: "secret-token" },
    } as never);
    // Thread shell does not exist yet while launchThread is in flight.
    vi.mocked(readThreadShell).mockReturnValue(null);

    const ref = { environmentId: ENV_ID, threadId: THREAD_A };
    trackSessionEphemeralThread(ref);
    deleteSessionEphemeralThreadOnLeave(ref);
    await flushMicrotasks();

    // Even after the pre-creation HTTP 204 fallback, pending deletion stays armed.
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(isPendingEphemeralLeaveDeletion(ref)).toBe(true);
    expect(isTrackedSessionEphemeralThread(ref)).toBe(true);

    // Server commits the ephemeral thread and startThreadTurn resolves.
    vi.mocked(readThreadShell).mockReturnValue({ id: THREAD_A, ephemeral: true } as never);
    flushPendingEphemeralLeaveDeletion(ref);
    await flushMicrotasks();
    expect(runAtomCommand).toHaveBeenCalledTimes(2);
    expect(isPendingEphemeralLeaveDeletion(ref)).toBe(false);
    expect(isTrackedSessionEphemeralThread(ref)).toBe(false);

    // Subsequent flushes are no-ops.
    flushPendingEphemeralLeaveDeletion(ref);
    await flushMicrotasks();
    expect(runAtomCommand).toHaveBeenCalledTimes(2);
  });
});
