import { EnvironmentId, ThreadId } from "@zerocode/contracts";
import { describe, expect, it } from "vite-plus/test";

import { shouldBlockLeavingEphemeralThread } from "./ephemeralLeaveGuard";

const ACTIVE_REF = {
  environmentId: EnvironmentId.make("env-1"),
  threadId: ThreadId.make("thread-ephemeral"),
};

const OTHER_REF = {
  environmentId: EnvironmentId.make("env-1"),
  threadId: ThreadId.make("thread-other"),
};

describe("shouldBlockLeavingEphemeralThread", () => {
  it("blocks navigating away from an active ephemeral server thread to another thread or home", () => {
    expect(
      shouldBlockLeavingEphemeralThread({
        activeThreadRef: ACTIVE_REF,
        isEphemeralServerThread: true,
        currentPathname: `/${ACTIVE_REF.environmentId}/${ACTIVE_REF.threadId}`,
        nextPathname: `/${OTHER_REF.environmentId}/${OTHER_REF.threadId}`,
      }),
    ).toBe(true);

    expect(
      shouldBlockLeavingEphemeralThread({
        activeThreadRef: ACTIVE_REF,
        isEphemeralServerThread: true,
        currentPathname: `/${ACTIVE_REF.environmentId}/${ACTIVE_REF.threadId}`,
        nextPathname: "/",
      }),
    ).toBe(true);
  });

  it("allows staying on the same pathname or navigating to app modal pages", () => {
    expect(
      shouldBlockLeavingEphemeralThread({
        activeThreadRef: ACTIVE_REF,
        isEphemeralServerThread: true,
        currentPathname: `/${ACTIVE_REF.environmentId}/${ACTIVE_REF.threadId}`,
        nextPathname: `/${ACTIVE_REF.environmentId}/${ACTIVE_REF.threadId}`,
      }),
    ).toBe(false);

    expect(
      shouldBlockLeavingEphemeralThread({
        activeThreadRef: ACTIVE_REF,
        isEphemeralServerThread: true,
        currentPathname: `/${ACTIVE_REF.environmentId}/${ACTIVE_REF.threadId}`,
        nextPathname: "/settings",
      }),
    ).toBe(false);

    expect(
      shouldBlockLeavingEphemeralThread({
        activeThreadRef: ACTIVE_REF,
        isEphemeralServerThread: true,
        currentPathname: `/${ACTIVE_REF.environmentId}/${ACTIVE_REF.threadId}`,
        nextPathname: "/usage",
      }),
    ).toBe(false);
  });

  it("allows navigating from a draft pathname to the same thread route", () => {
    expect(
      shouldBlockLeavingEphemeralThread({
        activeThreadRef: ACTIVE_REF,
        isEphemeralServerThread: true,
        currentPathname: "/draft/draft-1",
        nextPathname: `/${ACTIVE_REF.environmentId}/${ACTIVE_REF.threadId}`,
      }),
    ).toBe(false);
  });

  it("does not block when the thread is not an active ephemeral server thread", () => {
    expect(
      shouldBlockLeavingEphemeralThread({
        activeThreadRef: ACTIVE_REF,
        isEphemeralServerThread: false,
        currentPathname: `/${ACTIVE_REF.environmentId}/${ACTIVE_REF.threadId}`,
        nextPathname: "/",
      }),
    ).toBe(false);

    expect(
      shouldBlockLeavingEphemeralThread({
        activeThreadRef: null,
        isEphemeralServerThread: true,
        currentPathname: `/${ACTIVE_REF.environmentId}/${ACTIVE_REF.threadId}`,
        nextPathname: "/",
      }),
    ).toBe(false);
  });
});
