import { environmentEndpointUrl, scopedThreadKey } from "@zerocode/client-runtime/environment";
import { runAtomCommand } from "@zerocode/client-runtime/state/runtime";
import {
  EPHEMERAL_THREADS_CLEANUP_PATH,
  type EnvironmentId,
  type ScopedThreadRef,
  type ThreadId,
} from "@zerocode/contracts";
import { useEffect } from "react";

import { useComposerDraftStore } from "../composerDraftStore";
import { useDiffPanelStore } from "../diffPanelStore";
import { usePreviewMiniPlayerStore } from "../previewMiniPlayerStore";
import { clearThreadPreviewState } from "../previewStateStore";
import { useRightPanelStore } from "../rightPanelStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readThreadShell } from "../state/entities";
import { readPreparedConnection } from "../state/session";
import { threadEnvironment } from "../state/threads";
import { useTerminalUiStateStore } from "../terminalUiStateStore";
import { useUiStateStore } from "../uiStateStore";
import { releaseComposerDraftUploads } from "./composerDraftUploads";

const EPHEMERAL_CLEANUP_BATCH_SIZE = 256;

const trackedEphemeralThreads = new Map<EnvironmentId, Set<ThreadId>>();
const keptEphemeralThreadKeys = new Set<string>();
const pendingLeaveDeletionKeys = new Set<string>();

export function trackSessionEphemeralThread(threadRef: ScopedThreadRef): void {
  if (keptEphemeralThreadKeys.has(scopedThreadKey(threadRef))) return;
  let ids = trackedEphemeralThreads.get(threadRef.environmentId);
  if (ids === undefined) {
    ids = new Set();
    trackedEphemeralThreads.set(threadRef.environmentId, ids);
  }
  ids.add(threadRef.threadId);
}

export function untrackSessionEphemeralThread(threadRef: ScopedThreadRef): void {
  pendingLeaveDeletionKeys.delete(scopedThreadKey(threadRef));
  const ids = trackedEphemeralThreads.get(threadRef.environmentId);
  if (ids === undefined) return;
  ids.delete(threadRef.threadId);
  if (ids.size === 0) {
    trackedEphemeralThreads.delete(threadRef.environmentId);
  }
}

export function isTrackedSessionEphemeralThread(threadRef: ScopedThreadRef): boolean {
  return trackedEphemeralThreads.get(threadRef.environmentId)?.has(threadRef.threadId) === true;
}

export function isPendingEphemeralLeaveDeletion(threadRef: ScopedThreadRef): boolean {
  return pendingLeaveDeletionKeys.has(scopedThreadKey(threadRef));
}

export function markSessionEphemeralThreadKept(threadRef: ScopedThreadRef): void {
  const key = scopedThreadKey(threadRef);
  keptEphemeralThreadKeys.add(key);
  untrackSessionEphemeralThread(threadRef);
}

export function unmarkSessionEphemeralThreadKept(threadRef: ScopedThreadRef): void {
  keptEphemeralThreadKeys.delete(scopedThreadKey(threadRef));
}

function isSessionEphemeralThreadKept(threadRef: ScopedThreadRef): boolean {
  return keptEphemeralThreadKeys.has(scopedThreadKey(threadRef));
}

export function isActiveSessionEphemeralThread(threadRef: ScopedThreadRef): boolean {
  if (isSessionEphemeralThreadKept(threadRef)) return false;
  const shell = readThreadShell(threadRef);
  return shell !== null ? shell.ephemeral === true : isTrackedSessionEphemeralThread(threadRef);
}

export function listTrackedSessionEphemeralThreads(): ReadonlyArray<ScopedThreadRef> {
  const refs: Array<ScopedThreadRef> = [];
  for (const [environmentId, ids] of trackedEphemeralThreads) {
    for (const threadId of ids) {
      refs.push({ environmentId, threadId });
    }
  }
  return refs;
}

export function clearTrackedSessionEphemeralThreads(): void {
  trackedEphemeralThreads.clear();
  keptEphemeralThreadKeys.clear();
  pendingLeaveDeletionKeys.clear();
}

function cleanupClientEphemeralThreadState(threadRef: ScopedThreadRef): void {
  releaseComposerDraftUploads(threadRef);
  useComposerDraftStore.getState().clearDraftThread(threadRef);
  useTerminalUiStateStore.getState().clearTerminalUiState(threadRef);
  clearThreadPreviewState(threadRef);
  useRightPanelStore.getState().removeThread(threadRef);
  useDiffPanelStore.getState().removeThread(threadRef);
  usePreviewMiniPlayerStore.getState().removeThread(threadRef);
  useUiStateStore.getState().unmarkSuperProjectKept(scopedThreadKey(threadRef));
}

type CleanupPreparedConnection = NonNullable<ReturnType<typeof readPreparedConnection>>;

function supportsHttpEphemeralCleanup(
  prepared: ReturnType<typeof readPreparedConnection>,
): prepared is CleanupPreparedConnection {
  return (
    prepared !== null &&
    (prepared.httpAuthorization === null || prepared.httpAuthorization._tag === "Bearer")
  );
}

async function sendEphemeralThreadsCleanupHttpBatch(
  prepared: CleanupPreparedConnection,
  threadIds: ReadonlyArray<ThreadId>,
  options: { readonly keepalive: boolean },
): Promise<boolean> {
  if (threadIds.length === 0) return true;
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
      keepalive: options.keepalive,
      ...(prepared.httpAuthorization === null ? { credentials: "include" as const } : {}),
      headers,
      body: JSON.stringify({ threadIds }),
    });
    return response.ok;
  } catch {
    return false;
  }
}

async function deleteEphemeralThreadViaRpc(threadRef: ScopedThreadRef): Promise<boolean> {
  try {
    const result = await runAtomCommand(
      appAtomRegistry,
      threadEnvironment.delete,
      {
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId },
      },
      { reportFailure: false, reportDefect: false },
    );
    return result?._tag === "Success";
  } catch {
    return false;
  }
}

async function deleteEphemeralThreadOnServer(
  threadRef: ScopedThreadRef,
): Promise<{ readonly deleted: boolean; readonly viaRpc: boolean }> {
  if (await deleteEphemeralThreadViaRpc(threadRef)) {
    return { deleted: true, viaRpc: true };
  }
  const prepared = readPreparedConnection(threadRef.environmentId);
  if (!supportsHttpEphemeralCleanup(prepared)) {
    return { deleted: false, viaRpc: false };
  }
  const deleted = await sendEphemeralThreadsCleanupHttpBatch(prepared, [threadRef.threadId], {
    keepalive: true,
  });
  return { deleted, viaRpc: false };
}

export function deleteSessionEphemeralThreadOnLeave(threadRef: ScopedThreadRef): void {
  const key = scopedThreadKey(threadRef);
  if (keptEphemeralThreadKeys.has(key)) return;
  const shell = readThreadShell(threadRef);
  const isEphemeral =
    shell !== null ? shell.ephemeral === true : isTrackedSessionEphemeralThread(threadRef);
  if (!isEphemeral) {
    untrackSessionEphemeralThread(threadRef);
    return;
  }
  const shellExistedAtLeave = shell !== null;
  trackSessionEphemeralThread(threadRef);
  pendingLeaveDeletionKeys.add(key);
  cleanupClientEphemeralThreadState(threadRef);
  void deleteEphemeralThreadOnServer(threadRef).then(({ deleted, viaRpc }) => {
    if (keptEphemeralThreadKeys.has(key)) return;
    // HTTP cleanup returns 204 even before in-flight thread creation commits; keep pending
    // deletion active in that case so post-creation flush or send abort still catches it.
    if (deleted && (shellExistedAtLeave || viaRpc)) {
      untrackSessionEphemeralThread(threadRef);
    }
  });
}

export function flushPendingEphemeralLeaveDeletion(threadRef: ScopedThreadRef): void {
  const key = scopedThreadKey(threadRef);
  if (!pendingLeaveDeletionKeys.delete(key)) return;
  if (keptEphemeralThreadKeys.has(key)) return;
  const shell = readThreadShell(threadRef);
  if (shell !== null && shell.ephemeral !== true) {
    untrackSessionEphemeralThread(threadRef);
    return;
  }
  trackSessionEphemeralThread(threadRef);
  cleanupClientEphemeralThreadState(threadRef);
  void deleteEphemeralThreadOnServer(threadRef).then(({ deleted }) => {
    if (keptEphemeralThreadKeys.has(key)) return;
    if (deleted) {
      untrackSessionEphemeralThread(threadRef);
    } else {
      pendingLeaveDeletionKeys.add(key);
    }
  });
}

export function flushSessionEphemeralThreadsCleanup(): void {
  if (trackedEphemeralThreads.size === 0) return;
  const pendingByEnvironment = new Map<EnvironmentId, Array<ThreadId>>();
  const staleRefs: Array<ScopedThreadRef> = [];
  for (const [environmentId, ids] of trackedEphemeralThreads) {
    const stillEphemeral: Array<ThreadId> = [];
    for (const threadId of ids) {
      const ref = { environmentId, threadId };
      if (keptEphemeralThreadKeys.has(scopedThreadKey(ref))) {
        staleRefs.push(ref);
        continue;
      }
      const shell = readThreadShell(ref);
      if (shell !== null && shell.ephemeral !== true) {
        staleRefs.push(ref);
        continue;
      }
      stillEphemeral.push(threadId);
    }
    if (stillEphemeral.length > 0) {
      pendingByEnvironment.set(environmentId, stillEphemeral);
    }
  }
  for (const ref of staleRefs) {
    untrackSessionEphemeralThread(ref);
  }

  for (const [environmentId, threadIds] of pendingByEnvironment) {
    const prepared = readPreparedConnection(environmentId);
    if (supportsHttpEphemeralCleanup(prepared)) {
      for (let index = 0; index < threadIds.length; index += EPHEMERAL_CLEANUP_BATCH_SIZE) {
        const batch = threadIds.slice(index, index + EPHEMERAL_CLEANUP_BATCH_SIZE);
        void sendEphemeralThreadsCleanupHttpBatch(prepared, batch, { keepalive: true }).then(
          (ok) => {
            if (!ok) return;
            for (const threadId of batch) {
              untrackSessionEphemeralThread({ environmentId, threadId });
            }
          },
        );
      }
      continue;
    }

    for (const threadId of threadIds) {
      const ref = { environmentId, threadId };
      void deleteEphemeralThreadViaRpc(ref).then((deleted) => {
        if (deleted) {
          untrackSessionEphemeralThread(ref);
        }
      });
    }
  }
}

export function EphemeralThreadsCleanupCoordinator() {
  // oxlint-disable-next-line zerocode/no-unreasoned-state-sync -- subscribes to browser pagehide events to delete session ephemeral threads when leaving the app
  useEffect(() => {
    const handlePageHide = () => {
      flushSessionEphemeralThreadsCleanup();
    };
    window.addEventListener("pagehide", handlePageHide);
    return () => {
      window.removeEventListener("pagehide", handlePageHide);
    };
  }, []);

  return null;
}
