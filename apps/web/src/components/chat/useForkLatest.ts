import { useAtomValue } from "@effect/atom-react";
import {
  FORK_UNAVAILABLE,
  type ForkLatest,
} from "@zerocode/client-runtime/state/composer-dispatch";
import { resolveLatestForkTarget } from "@zerocode/client-runtime/state/threads";
import type { RunId, ScopedThreadRef, ThreadId } from "@zerocode/contracts";
import { useMessages } from "gt-react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import { toastManager } from "../ui/toast";

/** `/fork`: forks from the last completed reply, or undefined while there is none to fork from. */
export function useForkLatest(input: {
  /** Null while the thread cannot be forked or another request owns the composer. */
  readonly threadRef: ScopedThreadRef | null;
  readonly routeThreadKey: string;
  readonly currentRouteThreadKeyRef: { readonly current: string | null };
  readonly onForkFromRun: (target: {
    readonly sourceThreadId: ThreadId;
    readonly runId: RunId;
  }) => Promise<void>;
}): ForkLatest | undefined {
  const { threadRef, routeThreadKey, currentRouteThreadKeyRef, onForkFromRun } = input;
  const messages = useMessages();
  const targetAtom = environmentThreadDetails.latestForkTargetAtom(threadRef);
  const target = useAtomValue(targetAtom);
  const canStillFork = useStableCallback(() => threadRef !== null);
  const forkLatest = useStableCallback(async (consumeCommand: () => boolean) => {
    const resolved = await resolveLatestForkTarget(
      appAtomRegistry,
      targetAtom,
      threadEnvironment.loadEarlierHistory,
    );
    if (currentRouteThreadKeyRef.current !== routeThreadKey) return;
    if (!resolved || !canStillFork()) {
      toastManager.add({ type: "info", title: messages(FORK_UNAVAILABLE) });
      return;
    }
    if (consumeCommand()) await onForkFromRun(resolved);
  });
  return target ? forkLatest : undefined;
}
