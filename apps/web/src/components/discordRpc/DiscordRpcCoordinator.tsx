import { useAtomMount } from "@effect/atom-react";
import type { EnvironmentId } from "@zerocode/contracts";
import {
  resolveEffectiveDiscordRpcClientId,
  type DiscordRpcPresenceContext,
  type DiscordRpcResolvedActivity,
  type DiscordRpcSettings,
} from "@zerocode/contracts/discord-rpc";
import { areDiscordRpcActivitiesEqual, buildDiscordRpcActivity } from "@zerocode/shared/discordRpc";
import { useEffect, useRef } from "react";

import { useClientSettings, useClientSettingsHydrated } from "../../hooks/useSettings";
import {
  discordRpcBridgeSubscriptionAtom,
  setLiveDiscordRpcContext,
  syncDiscordRpcPresence,
} from "../../state/discordRpc";
import { usePrimaryEnvironment } from "../../state/environments";
import {
  APP_SESSION_STARTED_AT_MS,
  buildDiscordPresenceContext,
  useActiveDiscordWorkspaceSnapshot,
} from "./useActiveDiscordWorkspaceSnapshot";
import { useUserIdle, useWindowFocus } from "./useDiscordPresenceSignals";

const CLIENT_SYNC_DEBOUNCE_MS = 250;

interface LastDispatchedSync {
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly primaryConnected: boolean;
  readonly effectiveClientId: string;
  readonly visible: boolean;
  readonly activity: DiscordRpcResolvedActivity | null;
}

function createClearedDiscordRpcContext(): DiscordRpcPresenceContext {
  return {
    projectName: null,
    threadTitle: null,
    branch: null,
    providerName: null,
    modelName: null,
    agentStatus: "idle",
    isSuperProject: false,
    superProjectCount: 0,
    isEphemeralThread: false,
    isWindowFocused: false,
    isUserIdle: true,
    sessionStartedAtMs: APP_SESSION_STARTED_AT_MS,
    threadStartedAtMs: null,
    turnStartedAtMs: null,
  };
}

function ActiveDiscordRpcTracker({
  settings,
  primaryEnvironmentId,
  primaryConnected,
}: {
  readonly settings: DiscordRpcSettings;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly primaryConnected: boolean;
}) {
  useAtomMount(discordRpcBridgeSubscriptionAtom);

  const {
    activeThreadKey,
    projectName,
    threadTitle,
    branch,
    providerName,
    modelName,
    agentStatus,
    isSuperProject,
    superProjectCount,
    isEphemeralThread,
    shellWorkingStartedAtMs,
  } = useActiveDiscordWorkspaceSnapshot();
  const isWindowFocused = useWindowFocus();
  const idleTimeoutMs = settings.idleTimeoutMinutes > 0 ? settings.idleTimeoutMinutes * 60_000 : 0;
  const isUserIdle = useUserIdle(idleTimeoutMs);

  const threadTimingRef = useRef<{
    key: string | null;
    startedAtMs: number | null;
  }>({ key: null, startedAtMs: null });
  const turnTimingRef = useRef<{
    wasWorking: boolean;
    startedAtMs: number | null;
  }>({ wasWorking: false, startedAtMs: null });
  const lastDispatchedRef = useRef<LastDispatchedSync | null>(null);
  const pendingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // oxlint-disable-next-line zerocode/no-unreasoned-state-sync -- clears any pending trailing Discord RPC sync timer on unmount
  useEffect(() => {
    return () => {
      if (pendingTimerRef.current !== null) {
        clearTimeout(pendingTimerRef.current);
        pendingTimerRef.current = null;
      }
    };
  }, []);

  // oxlint-disable-next-line zerocode/no-unreasoned-state-sync -- publishes coalesced Discord Rich Presence updates over Desktop IPC or primary Server WS only when the effective presence payload changes
  useEffect(() => {
    if (threadTimingRef.current.key !== activeThreadKey) {
      threadTimingRef.current = {
        key: activeThreadKey,
        startedAtMs: activeThreadKey !== null ? Date.now() : null,
      };
    }

    if (agentStatus === "working") {
      if (shellWorkingStartedAtMs !== null) {
        turnTimingRef.current = {
          wasWorking: true,
          startedAtMs: shellWorkingStartedAtMs,
        };
      } else if (!turnTimingRef.current.wasWorking) {
        turnTimingRef.current = {
          wasWorking: true,
          startedAtMs: Date.now(),
        };
      }
    } else {
      turnTimingRef.current = { wasWorking: false, startedAtMs: null };
    }

    const context = buildDiscordPresenceContext(
      {
        projectName,
        threadTitle,
        branch,
        providerName,
        modelName,
        agentStatus,
        isSuperProject,
        superProjectCount,
        isEphemeralThread,
      },
      {
        isWindowFocused,
        isUserIdle,
        threadStartedAtMs: threadTimingRef.current.startedAtMs,
        turnStartedAtMs: turnTimingRef.current.startedAtMs,
      },
    );

    setLiveDiscordRpcContext(context);

    const effectiveClientId = resolveEffectiveDiscordRpcClientId(settings.clientId);
    const built = buildDiscordRpcActivity(settings, context);
    const nextSignature: LastDispatchedSync = {
      primaryEnvironmentId,
      primaryConnected,
      effectiveClientId,
      visible: built.visible,
      activity: built.visible ? built.activity : null,
    };

    if (pendingTimerRef.current !== null) {
      clearTimeout(pendingTimerRef.current);
      pendingTimerRef.current = null;
    }

    const previous = lastDispatchedRef.current;
    if (
      previous !== null &&
      previous.primaryEnvironmentId === nextSignature.primaryEnvironmentId &&
      previous.primaryConnected === nextSignature.primaryConnected &&
      previous.effectiveClientId === nextSignature.effectiveClientId &&
      previous.visible === nextSignature.visible &&
      areDiscordRpcActivitiesEqual(previous.activity, nextSignature.activity)
    ) {
      return;
    }

    const immediate =
      previous === null ||
      previous.primaryEnvironmentId !== nextSignature.primaryEnvironmentId ||
      previous.primaryConnected !== nextSignature.primaryConnected ||
      previous.effectiveClientId !== nextSignature.effectiveClientId ||
      previous.visible !== nextSignature.visible;

    const dispatch = () => {
      pendingTimerRef.current = null;
      lastDispatchedRef.current = nextSignature;
      void syncDiscordRpcPresence(settings, context, primaryEnvironmentId);
    };

    if (immediate) {
      dispatch();
    } else {
      pendingTimerRef.current = setTimeout(dispatch, CLIENT_SYNC_DEBOUNCE_MS);
    }
  }, [
    settings,
    primaryEnvironmentId,
    primaryConnected,
    activeThreadKey,
    projectName,
    threadTitle,
    branch,
    providerName,
    modelName,
    agentStatus,
    isSuperProject,
    superProjectCount,
    isEphemeralThread,
    shellWorkingStartedAtMs,
    isWindowFocused,
    isUserIdle,
  ]);

  return null;
}

export function DiscordRpcCoordinator() {
  const settings = useClientSettings((current) => current.discordRpc);
  // Until the saved settings load, the defaults would share a presence the user switched off.
  const enabled = useClientSettingsHydrated() && settings.enabled;
  const primaryEnvironment = usePrimaryEnvironment();
  const primaryEnvironmentId = primaryEnvironment?.environmentId ?? null;
  const primaryConnected = primaryEnvironment?.connection.phase === "connected";
  const wasEnabledRef = useRef(false);

  // oxlint-disable-next-line zerocode/no-unreasoned-state-sync -- sends a single clear sync when Discord Rich Presence transitions from enabled to disabled
  useEffect(() => {
    if (enabled) {
      wasEnabledRef.current = true;
      return;
    }
    if (!wasEnabledRef.current) return;
    wasEnabledRef.current = false;
    setLiveDiscordRpcContext(null);
    void syncDiscordRpcPresence(settings, createClearedDiscordRpcContext(), primaryEnvironmentId);
  }, [enabled, settings, primaryEnvironmentId]);

  if (!enabled) return null;

  return (
    <ActiveDiscordRpcTracker
      settings={settings}
      primaryEnvironmentId={primaryEnvironmentId}
      primaryConnected={primaryConnected}
    />
  );
}
