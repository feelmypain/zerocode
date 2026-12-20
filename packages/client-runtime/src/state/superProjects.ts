import { isListedThreadLineage, type EnvironmentId, type ThreadId } from "@zerocode/contracts";

import { scopeThreadRef, scopedThreadKey } from "../environment/index.ts";
import type { EnvironmentThreadShell, ThreadRunSummary } from "./models.ts";
import { hasUnseenRunFailure, threadWokeAt, type ThreadSnoozeShell } from "./threadSettled.ts";
import { getThreadSortTimestamp, type ThreadSortInput } from "./threadSort.ts";

export interface SuperProjectIdentityInput {
  readonly environmentId: EnvironmentId;
  readonly id: ThreadId;
  readonly lineage?: EnvironmentThreadShell["lineage"] | null | undefined;
  readonly managedProjectIds: ReadonlyArray<string>;
}

export interface SuperProjectMemberThreadInput extends SuperProjectIdentityInput {
  readonly projectId: string;
}

export interface SuperProjectStatusThreadInput extends ThreadSnoozeShell {
  readonly blockedOnThreadWait?: boolean | undefined;
  readonly lastVisitedAt?: string | null | undefined;
  readonly latestRun: ThreadRunSummary | null;
  readonly runtime?: {
    readonly status: string;
    readonly lastErrorClass?: string | null | undefined;
    readonly updatedAt?: string;
    readonly activeRunId?: unknown;
    readonly lastError?: unknown;
  } | null;
  readonly settledOverride?: EnvironmentThreadShell["settledOverride"] | undefined;
}

export type SuperProjectChildThreadInput = SuperProjectMemberThreadInput &
  ThreadSortInput & {
    readonly archivedAt: string | null;
    readonly ephemeral?: boolean | undefined;
    readonly settledOverride?: EnvironmentThreadShell["settledOverride"] | undefined;
    readonly latestRun?: ThreadRunSummary | null | undefined;
  };

export type SuperProjectMemberStatusDot = "attention" | "failed" | "unread" | "working";

export type SuperProjectChildThreadStatus =
  | "approval"
  | "input"
  | "request"
  | "limited"
  | "failed"
  | "working"
  | "woke"
  | "done";

type SuperProjectRowStatus =
  | "approval"
  | "input"
  | "request"
  | "preparing"
  | "working"
  | "waiting"
  | "failed"
  | "limited"
  | "ready";

function resolveSuperProjectRawStatus(
  thread: Pick<
    SuperProjectStatusThreadInput,
    | "hasPendingApprovals"
    | "hasPendingUserInput"
    | "pendingSubagentRequest"
    | "pendingGuestMessageCount"
    | "runtime"
    | "blockedOnThreadWait"
  >,
): SuperProjectRowStatus {
  if (thread.hasPendingApprovals || thread.pendingSubagentRequest === "approval") {
    return "approval";
  }
  if (thread.hasPendingUserInput || thread.pendingSubagentRequest === "user_input") {
    return "input";
  }
  if ((thread.pendingGuestMessageCount ?? 0) > 0) {
    return "request";
  }
  if (thread.runtime?.status === "running" && thread.blockedOnThreadWait === true) {
    return "waiting";
  }
  if (thread.runtime?.status === "preparing") {
    return "preparing";
  }
  if (
    thread.runtime != null &&
    ["queued", "starting", "running", "waiting"].includes(thread.runtime.status)
  ) {
    return "working";
  }
  if (thread.runtime?.status === "idle") {
    return "waiting";
  }
  if (thread.runtime?.status === "failed") {
    return thread.runtime.lastErrorClass === "usage_limit" ? "limited" : "failed";
  }
  return "ready";
}

function resolveSuperProjectRowStatus(
  thread: SuperProjectStatusThreadInput,
): SuperProjectRowStatus {
  const status = resolveSuperProjectRawStatus(thread);
  if (status !== "failed" || thread.latestRun?.status !== "failed") return status;
  return hasUnseenRunFailure(thread) ? status : "ready";
}

function hasUnseenSuperProjectCompletion(
  thread: Pick<SuperProjectStatusThreadInput, "latestRun" | "lastVisitedAt">,
): boolean {
  if (!thread.latestRun?.completedAt) return false;
  if (thread.latestRun.status === "interrupted" || thread.latestRun.status === "cancelled") {
    return false;
  }
  const completedAt = Date.parse(thread.latestRun.completedAt);
  if (Number.isNaN(completedAt)) return false;
  if (!thread.lastVisitedAt) return false;
  const lastVisitedAt = Date.parse(thread.lastVisitedAt);
  if (Number.isNaN(lastVisitedAt)) return true;
  return completedAt > lastVisitedAt;
}

export function isSuperProjectThread(
  thread: SuperProjectIdentityInput,
  keptSuperProjectThreadKeys?: ReadonlySet<string>,
): boolean {
  if (thread.lineage && !isListedThreadLineage(thread.lineage)) return false;
  if (thread.managedProjectIds.length > 0) return true;
  if (keptSuperProjectThreadKeys && keptSuperProjectThreadKeys.size > 0) {
    return keptSuperProjectThreadKeys.has(
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
    );
  }
  return false;
}

// A coordinator can run in its private scratch folder. The shared scratch
// project also backs every unrelated No project chat on the machine.
export function superProjectMemberIds<Id extends string>(
  primaryId: Id,
  managedIds: readonly Id[],
  primaryIsScratch: boolean,
): readonly Id[] {
  return primaryIsScratch ? managedIds : [primaryId, ...managedIds];
}

export function collectActiveSuperProjectMemberKeys(
  threads: ReadonlyArray<SuperProjectMemberThreadInput>,
  keptSuperProjectThreadKeys?: ReadonlySet<string>,
  scratchKeys?: ReadonlySet<string>,
): Set<string> {
  const memberKeys = new Set<string>();
  for (const thread of threads) {
    if (!isSuperProjectThread(thread, keptSuperProjectThreadKeys)) continue;
    const prefix = `${thread.environmentId}:`;
    const ids = superProjectMemberIds(
      thread.projectId,
      thread.managedProjectIds,
      scratchKeys?.has(prefix + thread.projectId) === true,
    );
    for (const id of ids) {
      const key = prefix + id;
      if (!scratchKeys?.has(key)) memberKeys.add(key);
    }
  }
  return memberKeys;
}

/**
 * Filters out non-Super-Project active threads belonging to active Super Project member projects
 * so they live inside their Super Project card instead of duplicating in the top-level Inbox list.
 * Explicit project filtering still shows matching threads directly.
 */
export function filterTopLevelInboxActiveThreads<T extends SuperProjectMemberThreadInput>(input: {
  readonly threads: readonly T[];
  readonly superProjectMemberKeys: ReadonlySet<string>;
  readonly isScopedToProjects: boolean;
  readonly keptSuperProjectThreadKeys?: ReadonlySet<string>;
}): T[] {
  if (input.isScopedToProjects || input.superProjectMemberKeys.size === 0) {
    return [...input.threads];
  }
  return input.threads.filter((thread) => {
    if (isSuperProjectThread(thread, input.keptSuperProjectThreadKeys)) return true;
    return !input.superProjectMemberKeys.has(`${thread.environmentId}:${thread.projectId}`);
  });
}

/**
 * Highest-urgency rolled-up status dot for a Super Project member row across its active
 * (non-settled) child threads so collapsed members still surface alerts, failures, completions,
 * and live work.
 */
export function resolveSuperProjectMemberStatusDot(
  threads: ReadonlyArray<SuperProjectStatusThreadInput>,
  now?: string,
): SuperProjectMemberStatusDot | null {
  const liveThreads = threads.filter((thread) => thread.settledOverride !== "settled");
  if (liveThreads.length === 0) return null;
  const statuses = new Set(liveThreads.map(resolveSuperProjectRowStatus));
  if (
    statuses.has("input") ||
    statuses.has("approval") ||
    statuses.has("request") ||
    statuses.has("limited")
  ) {
    return "attention";
  }
  if (statuses.has("failed")) return "failed";
  if (now !== undefined && liveThreads.some((thread) => threadWokeAt(thread, { now }) !== null)) {
    return "attention";
  }
  const hasUnread = liveThreads.some(
    (thread) =>
      resolveSuperProjectRowStatus(thread) === "ready" && hasUnseenSuperProjectCompletion(thread),
  );
  if (hasUnread) return "unread";
  if (statuses.has("working") || statuses.has("preparing")) return "working";
  return null;
}

export function resolveSuperProjectChildThreadStatus(
  thread: SuperProjectStatusThreadInput,
  now?: string,
): SuperProjectChildThreadStatus | null {
  if (thread.settledOverride === "settled") return null;
  const status = resolveSuperProjectRowStatus(thread);
  switch (status) {
    case "approval":
    case "input":
    case "request":
    case "limited":
    case "failed":
      return status;
    case "preparing":
    case "working":
      return "working";
    default:
      break;
  }
  if (now !== undefined && threadWokeAt(thread, { now }) !== null) return "woke";
  if (status === "ready" && hasUnseenSuperProjectCompletion(thread)) return "done";
  return null;
}

/**
 * Chats belonging to a member project inside a Super Project (excluding the Super Project
 * itself, other Super Projects, nested, ephemeral, and archived threads), active before
 * settled and newest first within each group.
 */
export function resolveSuperProjectChildThreads<T extends SuperProjectChildThreadInput>(input: {
  readonly threads: readonly T[];
  readonly environmentId: EnvironmentId;
  readonly memberProjectId: string;
  readonly superThreadId: ThreadId;
  readonly keptSuperProjectThreadKeys?: ReadonlySet<string>;
}): T[] {
  const matching = input.threads.filter(
    (thread) =>
      thread.environmentId === input.environmentId &&
      thread.projectId === input.memberProjectId &&
      thread.id !== input.superThreadId &&
      thread.archivedAt === null &&
      thread.ephemeral !== true &&
      (!thread.lineage || isListedThreadLineage(thread.lineage)) &&
      !isSuperProjectThread(thread, input.keptSuperProjectThreadKeys),
  );
  if (matching.length < 2) return matching;
  return matching
    .map((thread) => ({
      thread,
      settled: thread.settledOverride === "settled" ? 1 : 0,
      timestamp: getThreadSortTimestamp(thread, "updated_at"),
    }))
    .sort(
      (left, right) =>
        left.settled - right.settled ||
        right.timestamp - left.timestamp ||
        left.thread.id.localeCompare(right.thread.id),
    )
    .map(({ thread }) => thread);
}
