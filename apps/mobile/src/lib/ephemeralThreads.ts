import { environmentEndpointUrl } from "@zerocode/client-runtime/environment";
import { runAtomCommand } from "@zerocode/client-runtime/state/runtime";
import { EPHEMERAL_THREADS_CLEANUP_PATH, type ScopedThreadRef } from "@zerocode/contracts";
import * as Option from "effect/Option";

import { scopedThreadKey } from "./scopedEntities";
import { appAtomRegistry } from "../state/atom-registry";
import { environmentSession } from "../state/session";
import { environmentThreadShells, threadEnvironment } from "../state/threads";

const trackedMobileEphemeralThreadKeys = new Set<string>();
const keptMobileEphemeralThreadKeys = new Set<string>();
const pendingLeaveDeletionKeys = new Set<string>();

export function trackMobileEphemeralThread(ref: ScopedThreadRef): void {
  const key = scopedThreadKey(ref.environmentId, ref.threadId);
  keptMobileEphemeralThreadKeys.delete(key);
  pendingLeaveDeletionKeys.delete(key);
  trackedMobileEphemeralThreadKeys.add(key);
}

export function untrackMobileEphemeralThread(ref: ScopedThreadRef): void {
  trackedMobileEphemeralThreadKeys.delete(scopedThreadKey(ref.environmentId, ref.threadId));
}

export function isTrackedMobileEphemeralThread(ref: ScopedThreadRef): boolean {
  return trackedMobileEphemeralThreadKeys.has(scopedThreadKey(ref.environmentId, ref.threadId));
}

export function markMobileEphemeralThreadKept(ref: ScopedThreadRef): void {
  const key = scopedThreadKey(ref.environmentId, ref.threadId);
  keptMobileEphemeralThreadKeys.add(key);
  pendingLeaveDeletionKeys.delete(key);
}

export function unmarkMobileEphemeralThreadKept(ref: ScopedThreadRef): void {
  keptMobileEphemeralThreadKeys.delete(scopedThreadKey(ref.environmentId, ref.threadId));
}

export function isMobileEphemeralThreadKept(ref: ScopedThreadRef): boolean {
  return keptMobileEphemeralThreadKeys.has(scopedThreadKey(ref.environmentId, ref.threadId));
}

export function trackOpenedMobileEphemeralThread(ref: ScopedThreadRef): void {
  const key = scopedThreadKey(ref.environmentId, ref.threadId);
  if (keptMobileEphemeralThreadKeys.has(key)) {
    return;
  }
  const shell = appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref));
  if (shell?.ephemeral === true) {
    pendingLeaveDeletionKeys.delete(key);
    trackedMobileEphemeralThreadKeys.add(key);
  }
}

async function postMobileEphemeralThreadCleanupHttp(ref: ScopedThreadRef): Promise<boolean> {
  const prepared = Option.getOrNull(
    appAtomRegistry.get(environmentSession.preparedConnectionValueAtom(ref.environmentId)),
  );
  if (
    prepared === null ||
    (prepared.httpAuthorization !== null && prepared.httpAuthorization._tag !== "Bearer")
  ) {
    return false;
  }
  const url = environmentEndpointUrl(prepared.httpBaseUrl, EPHEMERAL_THREADS_CLEANUP_PATH);
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (prepared.httpAuthorization?._tag === "Bearer") {
    headers.authorization = `Bearer ${prepared.httpAuthorization.token}`;
  }
  try {
    const response = await globalThis.fetch(url, {
      method: "POST",
      keepalive: true,
      ...(prepared.httpAuthorization === null ? { credentials: "include" as const } : {}),
      headers,
      body: JSON.stringify({ threadIds: [ref.threadId] }),
    });
    return response.ok;
  } catch {
    return false;
  }
}

async function dispatchMobileEphemeralThreadDeletion(ref: ScopedThreadRef): Promise<boolean> {
  try {
    const result = await runAtomCommand(
      appAtomRegistry,
      threadEnvironment.delete,
      {
        environmentId: ref.environmentId,
        input: { threadId: ref.threadId },
      },
      { reportFailure: false },
    );
    if (result?._tag === "Success") {
      return true;
    }
  } catch {
    // Fall back to HTTP cleanup when the WebSocket RPC fails or is unavailable.
  }

  return postMobileEphemeralThreadCleanupHttp(ref);
}

export function deleteMobileEphemeralThreadOnLeave(ref: ScopedThreadRef): void {
  const key = scopedThreadKey(ref.environmentId, ref.threadId);
  if (keptMobileEphemeralThreadKeys.has(key)) {
    untrackMobileEphemeralThread(ref);
    return;
  }
  const shell = appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref));
  const eligible = shell !== null ? shell.ephemeral === true : isTrackedMobileEphemeralThread(ref);
  if (!eligible) {
    untrackMobileEphemeralThread(ref);
    return;
  }
  // Keep tracked until deletion is confirmed so failed attempts stay eligible for retry.
  trackedMobileEphemeralThreadKeys.add(key);
  // Keep a pending marker in case outbox creation finishes after the user already left.
  pendingLeaveDeletionKeys.add(key);
  const hadLiveShell = shell !== null;
  void dispatchMobileEphemeralThreadDeletion(ref).then((deleted) => {
    if (!deleted) {
      return;
    }
    if (hadLiveShell) {
      pendingLeaveDeletionKeys.delete(key);
    }
    untrackMobileEphemeralThread(ref);
  });
}

export function flushPendingMobileEphemeralDeletion(ref: ScopedThreadRef): void {
  const key = scopedThreadKey(ref.environmentId, ref.threadId);
  if (!pendingLeaveDeletionKeys.delete(key)) {
    return;
  }
  if (keptMobileEphemeralThreadKeys.has(key)) {
    untrackMobileEphemeralThread(ref);
    return;
  }
  const shell = appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref));
  if (shell !== null && shell.ephemeral !== true) {
    untrackMobileEphemeralThread(ref);
    return;
  }
  trackedMobileEphemeralThreadKeys.add(key);
  void dispatchMobileEphemeralThreadDeletion(ref).then((deleted) => {
    if (deleted) {
      untrackMobileEphemeralThread(ref);
    }
  });
}

export function clearTrackedMobileEphemeralThreads(): void {
  trackedMobileEphemeralThreadKeys.clear();
  keptMobileEphemeralThreadKeys.clear();
  pendingLeaveDeletionKeys.clear();
}
