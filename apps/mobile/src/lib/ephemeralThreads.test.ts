import { EPHEMERAL_THREADS_CLEANUP_PATH, EnvironmentId, ThreadId } from "@zerocode/contracts";
import * as Option from "effect/Option";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  preparedConnection: { _tag: "None" } as unknown,
  shellByThreadId: new Map<
    string,
    { readonly id: ThreadId; readonly ephemeral?: boolean } | null
  >(),
  runAtomCommand: vi.fn(),
  deleteCommand: { label: "thread.delete" },
}));

vi.mock("@zerocode/client-runtime/state/runtime", () => ({
  runAtomCommand: (...args: ReadonlyArray<unknown>) => mocks.runAtomCommand(...args),
}));

vi.mock("../state/session", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    environmentSession: {
      preparedConnectionValueAtom: () => Atom.make(mocks.preparedConnection),
    },
  };
});

vi.mock("../state/threads", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    environmentThreadShells: {
      threadShellAtom: (ref: { readonly threadId: ThreadId }) =>
        Atom.make(mocks.shellByThreadId.get(ref.threadId) ?? null),
    },
    threadEnvironment: {
      delete: mocks.deleteCommand,
    },
  };
});

import { appAtomRegistry } from "../state/atom-registry";
import {
  clearTrackedMobileEphemeralThreads,
  deleteMobileEphemeralThreadOnLeave,
  flushPendingMobileEphemeralDeletion,
  isMobileEphemeralThreadKept,
  isTrackedMobileEphemeralThread,
  markMobileEphemeralThreadKept,
  trackMobileEphemeralThread,
  trackOpenedMobileEphemeralThread,
  unmarkMobileEphemeralThreadKept,
  untrackMobileEphemeralThread,
} from "./ephemeralThreads";

const ENV_ID = EnvironmentId.make("env:mobile-ephemeral-test");
const THREAD_A = ThreadId.make("thread:mobile-ephemeral-a");
const THREAD_B = ThreadId.make("thread:mobile-ephemeral-b");
const THREAD_KEPT = ThreadId.make("thread:mobile-ephemeral-kept");

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("mobile ephemeralThreads leave cleanup", () => {
  afterEach(() => {
    clearTrackedMobileEphemeralThreads();
    mocks.shellByThreadId.clear();
    mocks.preparedConnection = Option.none();
    mocks.runAtomCommand.mockReset();
    vi.restoreAllMocks();
  });

  it("prefers threadEnvironment.delete over WebSocket on leave and untracks once confirmed", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    mocks.preparedConnection = Option.some({
      httpBaseUrl: "http://127.0.0.1:3773",
      httpAuthorization: { _tag: "Bearer", token: "secret-token" },
    });
    mocks.shellByThreadId.set(THREAD_A, { id: THREAD_A, ephemeral: true });
    let resolveDelete!: (value: unknown) => void;
    mocks.runAtomCommand.mockReturnValue(
      new Promise((resolve) => {
        resolveDelete = resolve;
      }),
    );

    const ref = { environmentId: ENV_ID, threadId: THREAD_A };
    trackMobileEphemeralThread(ref);
    expect(isTrackedMobileEphemeralThread(ref)).toBe(true);

    deleteMobileEphemeralThreadOnLeave(ref);

    // Remains tracked until deletion is confirmed.
    expect(isTrackedMobileEphemeralThread(ref)).toBe(true);
    expect(mocks.runAtomCommand).toHaveBeenCalledTimes(1);
    expect(mocks.runAtomCommand).toHaveBeenCalledWith(
      appAtomRegistry,
      mocks.deleteCommand,
      { environmentId: ENV_ID, input: { threadId: THREAD_A } },
      { reportFailure: false },
    );

    resolveDelete({ _tag: "Success", value: undefined });
    await flushMicrotasks();

    expect(isTrackedMobileEphemeralThread(ref)).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("falls back to bearer-authenticated HTTP cleanup when WS delete fails", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 204 }));
    mocks.runAtomCommand.mockResolvedValue({ _tag: "Failure", cause: "offline" });
    mocks.preparedConnection = Option.some({
      httpBaseUrl: "http://127.0.0.1:3773",
      httpAuthorization: { _tag: "Bearer", token: "secret-token" },
    });
    mocks.shellByThreadId.set(THREAD_A, { id: THREAD_A, ephemeral: true });

    const ref = { environmentId: ENV_ID, threadId: THREAD_A };
    trackMobileEphemeralThread(ref);
    deleteMobileEphemeralThreadOnLeave(ref);
    await flushMicrotasks();

    expect(mocks.runAtomCommand).toHaveBeenCalledTimes(1);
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
    expect(isTrackedMobileEphemeralThread(ref)).toBe(false);
  });

  it("falls back to credentialed HTTP cleanup for cookie-authenticated connections", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 204 }));
    mocks.runAtomCommand.mockRejectedValue(new Error("socket closed"));
    mocks.preparedConnection = Option.some({
      httpBaseUrl: "https://zerocode.local",
      httpAuthorization: null,
    });
    mocks.shellByThreadId.set(THREAD_A, { id: THREAD_A, ephemeral: true });

    deleteMobileEphemeralThreadOnLeave({ environmentId: ENV_ID, threadId: THREAD_A });
    await flushMicrotasks();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(url).toBe(`https://zerocode.local${EPHEMERAL_THREADS_CLEANUP_PATH}`);
    expect(init).toMatchObject({
      method: "POST",
      keepalive: true,
      credentials: "include",
    });
  });

  it("keeps the thread tracked for retry when both WS delete and HTTP cleanup fail", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(null, { status: 500 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    mocks.runAtomCommand
      .mockResolvedValueOnce({ _tag: "Failure", cause: "disconnected" })
      .mockResolvedValueOnce({ _tag: "Failure", cause: "disconnected" });
    mocks.preparedConnection = Option.some({
      httpBaseUrl: "http://127.0.0.1:3773",
      httpAuthorization: { _tag: "Bearer", token: "secret-token" },
    });
    const ref = { environmentId: ENV_ID, threadId: THREAD_A };
    mocks.shellByThreadId.set(THREAD_A, { id: THREAD_A, ephemeral: true });

    trackMobileEphemeralThread(ref);
    deleteMobileEphemeralThreadOnLeave(ref);
    await flushMicrotasks();

    // Non-ok HTTP response must NOT untrack the thread.
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(isTrackedMobileEphemeralThread(ref)).toBe(true);

    // Even if the shell later clears, the thread stays tracked and retries cleanly.
    mocks.shellByThreadId.delete(THREAD_A);
    deleteMobileEphemeralThreadOnLeave(ref);
    await flushMicrotasks();

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(isTrackedMobileEphemeralThread(ref)).toBe(false);
  });

  it("does not attempt HTTP fallback for DPoP or absent HTTP connections and stays tracked on WS failure", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    mocks.runAtomCommand.mockResolvedValue({ _tag: "Failure", cause: "disconnected" });
    mocks.preparedConnection = Option.some({
      httpBaseUrl: "https://relay.zerocode.test",
      httpAuthorization: { _tag: "Dpop", accessToken: "dpop-token", expiresAtEpochMs: 1 },
    });
    const refA = { environmentId: ENV_ID, threadId: THREAD_A };
    mocks.shellByThreadId.set(THREAD_A, { id: THREAD_A, ephemeral: true });

    deleteMobileEphemeralThreadOnLeave(refA);
    await flushMicrotasks();

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mocks.runAtomCommand).toHaveBeenCalledTimes(1);
    expect(isTrackedMobileEphemeralThread(refA)).toBe(true);
  });

  it("tracks opened live server ephemeral threads created in another client unless marked kept", async () => {
    mocks.runAtomCommand.mockResolvedValue({ _tag: "Success", value: undefined });
    const refA = { environmentId: ENV_ID, threadId: THREAD_A };
    const refKept = { environmentId: ENV_ID, threadId: THREAD_KEPT };
    mocks.shellByThreadId.set(THREAD_A, { id: THREAD_A, ephemeral: true });
    mocks.shellByThreadId.set(THREAD_KEPT, { id: THREAD_KEPT, ephemeral: true });

    // Opened from another client/session: tracked automatically.
    trackOpenedMobileEphemeralThread(refA);
    expect(isTrackedMobileEphemeralThread(refA)).toBe(true);

    // If the shell disappears before leave, leave deletion still fires because it was tracked.
    mocks.shellByThreadId.delete(THREAD_A);
    deleteMobileEphemeralThreadOnLeave(refA);
    await flushMicrotasks();
    expect(mocks.runAtomCommand).toHaveBeenCalledTimes(1);
    expect(isTrackedMobileEphemeralThread(refA)).toBe(false);

    // If already marked kept, opening must NOT re-track or clear the kept marker.
    markMobileEphemeralThreadKept(refKept);
    trackOpenedMobileEphemeralThread(refKept);
    expect(isMobileEphemeralThreadKept(refKept)).toBe(true);
    expect(isTrackedMobileEphemeralThread(refKept)).toBe(false);
  });

  it("skips promoted threads and threads marked kept, but deletes again if keep is reverted", async () => {
    mocks.runAtomCommand.mockResolvedValue({ _tag: "Success", value: undefined });
    mocks.shellByThreadId.set(THREAD_KEPT, { id: THREAD_KEPT, ephemeral: false });
    mocks.shellByThreadId.set(THREAD_A, { id: THREAD_A, ephemeral: true });

    const promotedRef = { environmentId: ENV_ID, threadId: THREAD_KEPT };
    trackMobileEphemeralThread(promotedRef);
    deleteMobileEphemeralThreadOnLeave(promotedRef);
    await flushMicrotasks();
    expect(mocks.runAtomCommand).not.toHaveBeenCalled();

    const refA = { environmentId: ENV_ID, threadId: THREAD_A };
    trackMobileEphemeralThread(refA);
    markMobileEphemeralThreadKept(refA);
    deleteMobileEphemeralThreadOnLeave(refA);
    await flushMicrotasks();
    expect(mocks.runAtomCommand).not.toHaveBeenCalled();

    unmarkMobileEphemeralThreadKept(refA);
    deleteMobileEphemeralThreadOnLeave(refA);
    await flushMicrotasks();
    expect(mocks.runAtomCommand).toHaveBeenCalledTimes(1);
  });

  it("flushes pending leave deletion once in-flight creation finishes", async () => {
    mocks.runAtomCommand.mockResolvedValue({ _tag: "Success", value: undefined });

    const refA = { environmentId: ENV_ID, threadId: THREAD_A };
    const refB = { environmentId: ENV_ID, threadId: THREAD_B };

    // Untracked thread without a shell is ignored.
    deleteMobileEphemeralThreadOnLeave(refB);
    flushPendingMobileEphemeralDeletion(refB);
    await flushMicrotasks();
    expect(mocks.runAtomCommand).not.toHaveBeenCalled();

    // Tracked ephemeral thread whose shell has not arrived yet: leaving marks pending deletion.
    trackMobileEphemeralThread(refA);
    deleteMobileEphemeralThreadOnLeave(refA);
    await flushMicrotasks();
    expect(mocks.runAtomCommand).toHaveBeenCalledTimes(1);

    // Outbox creation finishes afterwards and flushes the pending deletion once.
    flushPendingMobileEphemeralDeletion(refA);
    await flushMicrotasks();
    expect(mocks.runAtomCommand).toHaveBeenCalledTimes(2);

    // Subsequent flushes are no-ops.
    flushPendingMobileEphemeralDeletion(refA);
    await flushMicrotasks();
    expect(mocks.runAtomCommand).toHaveBeenCalledTimes(2);

    // Explicit untrack clears tracking before leave.
    trackMobileEphemeralThread(refB);
    untrackMobileEphemeralThread(refB);
    deleteMobileEphemeralThreadOnLeave(refB);
    await flushMicrotasks();
    expect(mocks.runAtomCommand).toHaveBeenCalledTimes(2);
  });
});
