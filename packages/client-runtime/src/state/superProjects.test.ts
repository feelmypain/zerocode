import { EnvironmentId, ProjectId, ProviderInstanceId, RunId, ThreadId } from "@zerocode/contracts";
import { describe, expect, it } from "vite-plus/test";

import { scopeThreadRef, scopedThreadKey } from "../environment/index.ts";
import type { ThreadRunSummary } from "./models.ts";
import {
  collectActiveSuperProjectMemberKeys,
  filterTopLevelInboxActiveThreads,
  isSuperProjectThread,
  resolveSuperProjectChildThreadStatus,
  resolveSuperProjectChildThreads,
  resolveSuperProjectMemberStatusDot,
  superProjectMemberIds,
  type SuperProjectChildThreadInput,
  type SuperProjectStatusThreadInput,
} from "./superProjects.ts";

const ENV_1 = EnvironmentId.make("env-1");
const ENV_2 = EnvironmentId.make("env-2");
const PROJ_ALPHA = ProjectId.make("alpha");
const PROJ_BETA = ProjectId.make("beta");
const PROJ_GAMMA = ProjectId.make("gamma");
const PROJ_DELTA = ProjectId.make("delta");

function makeLatestRun(overrides: Partial<ThreadRunSummary> = {}): ThreadRunSummary {
  return {
    runId: RunId.make("run-1"),
    status: "completed",
    requestedAt: "2026-03-09T10:00:00.000Z",
    startedAt: "2026-03-09T10:01:00.000Z",
    completedAt: "2026-03-09T10:05:00.000Z",
    assistantMessageId: null,
    ...overrides,
  };
}

function makeThread(
  overrides: Partial<SuperProjectChildThreadInput> & { readonly id: ThreadId },
): SuperProjectChildThreadInput {
  return {
    environmentId: ENV_1,
    projectId: PROJ_ALPHA,
    managedProjectIds: [],
    archivedAt: null,
    ephemeral: false,
    lineage: null,
    createdAt: "2026-03-01T00:00:00.000Z",
    updatedAt: "2026-03-01T00:00:00.000Z",
    latestUserMessageAt: null,
    settledOverride: null,
    ...overrides,
  };
}

function makeStatusThread(
  overrides: Partial<SuperProjectStatusThreadInput> = {},
): SuperProjectStatusThreadInput {
  return {
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    pendingGuestMessageCount: 0,
    blockedOnThreadWait: false,
    latestRun: makeLatestRun(),
    lastVisitedAt: "2026-03-09T10:06:00.000Z",
    runtime: null,
    settledOverride: null,
    snoozedUntil: null,
    ...overrides,
  };
}

describe("superProjects", () => {
  it("keeps unrelated No project threads in the inbox across scratch coordinators", () => {
    const scratch = makeThread({ id: ThreadId.make("unrelated") });
    const coordinator = makeThread({ id: ThreadId.make("group"), managedProjectIds: [PROJ_BETA] });
    const another = makeThread({
      id: ThreadId.make("other-group"),
      managedProjectIds: [PROJ_GAMMA],
    });
    const child = makeThread({ id: ThreadId.make("child"), projectId: PROJ_BETA });
    const elsewhere = makeThread({
      id: ThreadId.make("remote-group"),
      environmentId: ENV_2,
      managedProjectIds: [PROJ_BETA],
    });
    const threads = [scratch, coordinator, another, child, elsewhere];
    const keys = collectActiveSuperProjectMemberKeys(
      threads,
      undefined,
      new Set([`${ENV_1}:${PROJ_ALPHA}`]),
    );
    expect(keys).toEqual(
      new Set([
        `${ENV_1}:${PROJ_BETA}`,
        `${ENV_1}:${PROJ_GAMMA}`,
        `${ENV_2}:${PROJ_ALPHA}`,
        `${ENV_2}:${PROJ_BETA}`,
      ]),
    );
    expect(superProjectMemberIds(PROJ_ALPHA, [PROJ_BETA], true)).toEqual([PROJ_BETA]);
    expect(superProjectMemberIds(PROJ_ALPHA, [PROJ_BETA], false)).toEqual([PROJ_ALPHA, PROJ_BETA]);
    expect(
      filterTopLevelInboxActiveThreads({
        threads,
        superProjectMemberKeys: keys,
        isScopedToProjects: false,
      }),
    ).toEqual([scratch, coordinator, another, elsewhere]);
  });

  it("identifies Super Projects, honors kept keys, and excludes work shown under a parent", () => {
    const superThread = makeThread({
      id: ThreadId.make("super-1"),
      projectId: PROJ_ALPHA,
      managedProjectIds: [PROJ_BETA],
    });
    const keptSuper = makeThread({
      id: ThreadId.make("kept-1"),
      projectId: PROJ_GAMMA,
      managedProjectIds: [],
    });
    const regularThread = makeThread({
      id: ThreadId.make("regular-1"),
      projectId: PROJ_DELTA,
    });
    const subagentThread = makeThread({
      id: ThreadId.make("sub-1"),
      projectId: PROJ_DELTA,
      managedProjectIds: [PROJ_BETA],
      lineage: {
        rootThreadId: superThread.id,
        parentThreadId: superThread.id,
        relationshipToParent: "subagent",
      },
    });
    const sideChat = {
      ...superThread,
      lineage: {
        rootThreadId: superThread.id,
        parentThreadId: superThread.id,
        relationshipToParent: "fork" as const,
        sideChat: true,
      },
    };
    const workflowStep = {
      ...sideChat,
      lineage: { ...sideChat.lineage, sideChat: false, workflowStep: true },
    };
    const keptKeys = new Set([scopedThreadKey(scopeThreadRef(ENV_1, keptSuper.id))]);

    expect(isSuperProjectThread(superThread, keptKeys)).toBe(true);
    expect(isSuperProjectThread(keptSuper, keptKeys)).toBe(true);
    expect(isSuperProjectThread(keptSuper)).toBe(false);
    expect(isSuperProjectThread(regularThread, keptKeys)).toBe(false);
    expect(isSuperProjectThread(subagentThread, keptKeys)).toBe(false);
    expect(isSuperProjectThread(sideChat, keptKeys)).toBe(false);
    expect(isSuperProjectThread(workflowStep, keptKeys)).toBe(false);

    expect([
      ...collectActiveSuperProjectMemberKeys(
        [superThread, keptSuper, regularThread, subagentThread],
        keptKeys,
      ),
    ]).toEqual([`${ENV_1}:${PROJ_ALPHA}`, `${ENV_1}:${PROJ_BETA}`, `${ENV_1}:${PROJ_GAMMA}`]);
  });

  it("hides active member-project threads from top-level Inbox unless scoped to projects", () => {
    const superThread = makeThread({
      id: ThreadId.make("super-1"),
      projectId: PROJ_ALPHA,
      managedProjectIds: [PROJ_BETA],
    });
    const alphaChild = makeThread({ id: ThreadId.make("alpha-1"), projectId: PROJ_ALPHA });
    const betaChild = makeThread({ id: ThreadId.make("beta-1"), projectId: PROJ_BETA });
    const gammaStandalone = makeThread({ id: ThreadId.make("gamma-1"), projectId: PROJ_GAMMA });
    const otherEnvAlpha = makeThread({
      id: ThreadId.make("other-env-alpha"),
      environmentId: ENV_2,
      projectId: PROJ_ALPHA,
    });
    const memberKeys = collectActiveSuperProjectMemberKeys([superThread]);

    expect(
      filterTopLevelInboxActiveThreads({
        threads: [superThread, alphaChild, betaChild, gammaStandalone, otherEnvAlpha],
        superProjectMemberKeys: memberKeys,
        isScopedToProjects: false,
      }).map((thread) => thread.id),
    ).toEqual([superThread.id, gammaStandalone.id, otherEnvAlpha.id]);

    expect(
      filterTopLevelInboxActiveThreads({
        threads: [superThread, alphaChild, betaChild, gammaStandalone, otherEnvAlpha],
        superProjectMemberKeys: memberKeys,
        isScopedToProjects: true,
      }).map((thread) => thread.id),
    ).toEqual([superThread.id, alphaChild.id, betaChild.id, gammaStandalone.id, otherEnvAlpha.id]);
  });

  it("resolves member child threads active-before-settled, newest first, and excludes non-child rows", () => {
    const superId = ThreadId.make("super-1");
    const olderActive = makeThread({
      id: ThreadId.make("beta-older"),
      projectId: PROJ_BETA,
      updatedAt: "2026-03-01T10:00:00.000Z",
    });
    const newerActive = makeThread({
      id: ThreadId.make("beta-newer"),
      projectId: PROJ_BETA,
      updatedAt: "2026-03-02T10:00:00.000Z",
    });
    const newerSettled = makeThread({
      id: ThreadId.make("beta-settled"),
      projectId: PROJ_BETA,
      updatedAt: "2026-03-05T10:00:00.000Z",
      settledOverride: "settled",
    });
    const archived = makeThread({
      id: ThreadId.make("beta-archived"),
      projectId: PROJ_BETA,
      archivedAt: "2026-03-06T00:00:00.000Z",
    });
    const ephemeral = makeThread({
      id: ThreadId.make("beta-ephemeral"),
      projectId: PROJ_BETA,
      ephemeral: true,
    });
    const fork = {
      ...olderActive,
      id: ThreadId.make("beta-fork"),
      lineage: {
        rootThreadId: olderActive.id,
        parentThreadId: olderActive.id,
        relationshipToParent: "fork" as const,
      },
      pinnedAt: "2026-03-03T10:00:00.000Z",
    };
    const subagent = {
      ...fork,
      id: ThreadId.make("beta-subagent"),
      lineage: { ...fork.lineage, relationshipToParent: "subagent" as const },
    };
    const sideChat = {
      ...fork,
      id: ThreadId.make("beta-side-chat"),
      lineage: { ...fork.lineage, sideChat: true },
    };
    const workflowStep = {
      ...fork,
      id: ThreadId.make("beta-workflow-step"),
      lineage: { ...fork.lineage, workflowStep: true },
    };
    const anotherSuper = makeThread({
      id: ThreadId.make("beta-super"),
      projectId: PROJ_BETA,
      managedProjectIds: [PROJ_ALPHA],
    });
    const selfSuper = makeThread({
      id: superId,
      projectId: PROJ_BETA,
      managedProjectIds: [PROJ_ALPHA],
    });
    const otherEnv = makeThread({
      id: ThreadId.make("other-env-beta"),
      environmentId: ENV_2,
      projectId: PROJ_BETA,
    });

    const resolved = resolveSuperProjectChildThreads({
      threads: [
        olderActive,
        newerSettled,
        newerActive,
        archived,
        ephemeral,
        subagent,
        sideChat,
        workflowStep,
        fork,
        anotherSuper,
        selfSuper,
        otherEnv,
      ],
      environmentId: ENV_1,
      memberProjectId: PROJ_BETA,
      superThreadId: superId,
    });

    expect(resolved.map((thread) => thread.id)).toEqual([
      newerActive.id,
      fork.id,
      olderActive.id,
      newerSettled.id,
    ]);
  });

  it("breaks ties consistently even when child activity dates are unavailable", () => {
    const invalid = { projectId: PROJ_BETA, createdAt: "", updatedAt: "" };
    const first = makeThread({ ...invalid, id: ThreadId.make("alpha") });
    const second = makeThread({ ...invalid, id: ThreadId.make("beta") });
    expect(
      resolveSuperProjectChildThreads({
        threads: [second, first],
        environmentId: ENV_1,
        memberProjectId: PROJ_BETA,
        superThreadId: ThreadId.make("parent"),
      }),
    ).toEqual([first, second]);
  });

  it("rolls up urgency onto member status dots and resolves child statuses while ignoring settled children", () => {
    const now = "2026-03-09T10:06:00.000Z";
    const runningRuntime = {
      status: "running",
      activeRunId: null,
      providerInstanceId: ProviderInstanceId.make("codex"),
      lastError: null,
      updatedAt: "2026-03-09T10:00:00.000Z",
    };
    const idle = makeStatusThread();
    const waiting = makeStatusThread({ runtime: runningRuntime, blockedOnThreadWait: true });
    const working = makeStatusThread({ runtime: runningRuntime });
    const preparing = makeStatusThread({ runtime: { ...runningRuntime, status: "preparing" } });
    const unread = makeStatusThread({ lastVisitedAt: "2026-03-09T10:00:00.000Z" });
    const interruptedRun = makeStatusThread({
      latestRun: makeLatestRun({ status: "interrupted" }),
      lastVisitedAt: "2026-03-09T10:00:00.000Z",
    });
    const woke = makeStatusThread({ snoozedUntil: "2026-03-09T10:04:00.000Z" });
    const failed = makeStatusThread({
      runtime: { ...runningRuntime, status: "failed" },
      latestRun: makeLatestRun({ status: "failed", completedAt: "2026-03-09T10:10:00.000Z" }),
    });
    const seenFailure = makeStatusThread({
      runtime: { ...runningRuntime, status: "failed" },
      latestRun: makeLatestRun({ status: "failed", completedAt: "2026-03-09T10:04:00.000Z" }),
      lastVisitedAt: "2026-03-09T10:05:00.000Z",
    });
    const limited = makeStatusThread({
      runtime: { ...runningRuntime, status: "failed", lastErrorClass: "usage_limit" },
    });
    const approval = makeStatusThread({ hasPendingApprovals: true });
    const input = makeStatusThread({ hasPendingUserInput: true });
    const guestRequest = makeStatusThread({ pendingGuestMessageCount: 1 });
    const settledAlert = makeStatusThread({
      hasPendingUserInput: true,
      settledOverride: "settled",
    });

    expect(
      resolveSuperProjectMemberStatusDot(
        [idle, waiting, interruptedRun, seenFailure, settledAlert],
        now,
      ),
    ).toBeNull();
    expect(resolveSuperProjectMemberStatusDot([idle, working], now)).toBe("working");
    expect(resolveSuperProjectMemberStatusDot([idle, preparing], now)).toBe("working");
    expect(resolveSuperProjectMemberStatusDot([working, unread], now)).toBe("unread");
    expect(resolveSuperProjectMemberStatusDot([unread, woke], now)).toBe("attention");
    expect(resolveSuperProjectMemberStatusDot([woke, failed], now)).toBe("failed");
    expect(resolveSuperProjectMemberStatusDot([failed, input], now)).toBe("attention");
    expect(resolveSuperProjectMemberStatusDot([failed, approval], now)).toBe("attention");
    expect(resolveSuperProjectMemberStatusDot([failed, guestRequest], now)).toBe("attention");
    expect(resolveSuperProjectMemberStatusDot([failed, limited], now)).toBe("attention");

    expect(resolveSuperProjectChildThreadStatus(settledAlert, now)).toBeNull();
    expect(resolveSuperProjectChildThreadStatus(idle, now)).toBeNull();
    expect(resolveSuperProjectChildThreadStatus(waiting, now)).toBeNull();
    expect(resolveSuperProjectChildThreadStatus(seenFailure, now)).toBeNull();
    expect(resolveSuperProjectChildThreadStatus(working, now)).toBe("working");
    expect(resolveSuperProjectChildThreadStatus(preparing, now)).toBe("working");
    expect(resolveSuperProjectChildThreadStatus(unread, now)).toBe("done");
    expect(resolveSuperProjectChildThreadStatus(woke, now)).toBe("woke");
    expect(resolveSuperProjectChildThreadStatus(failed, now)).toBe("failed");
    expect(resolveSuperProjectChildThreadStatus(limited, now)).toBe("limited");
    expect(resolveSuperProjectChildThreadStatus(approval, now)).toBe("approval");
    expect(resolveSuperProjectChildThreadStatus(input, now)).toBe("input");
    expect(resolveSuperProjectChildThreadStatus(guestRequest, now)).toBe("request");
  });
});
