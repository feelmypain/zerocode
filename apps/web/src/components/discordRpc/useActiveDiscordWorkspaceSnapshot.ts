import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef, scopedThreadKey } from "@zerocode/client-runtime/environment";
import { isScratchProject } from "@zerocode/client-runtime/state/projects";
import { superProjectMemberIds } from "@zerocode/client-runtime/state/super-projects";
import { resolveProviderInstanceDisplayName } from "@zerocode/client-runtime/state/provider-instance-display";
import {
  resolveThreadWorkingStartedAt,
  threadRuntimeIsActive,
} from "@zerocode/client-runtime/state/shell";
import { normalizeManagedProjectIds, type EnvironmentId } from "@zerocode/contracts";
import type {
  DiscordRpcAgentStatus,
  DiscordRpcPresenceContext,
} from "@zerocode/contracts/discord-rpc";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

import { useComposerDraftStore } from "../../composerDraftStore";
import { useShownThreadRouteTarget } from "../../hooks/useShownThreadRouteTarget";
import { useProject, useQuietThreadShell, useServerConfigs } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { getTriggerDisplayModelName } from "../chat/providerIconUtils";

export const APP_SESSION_STARTED_AT_MS = Date.now();

interface ProviderDisplayEntry {
  readonly displayName: string;
  readonly modelNames: ReadonlyMap<string, string>;
}

type ProviderDisplayMap = ReadonlyMap<string, ProviderDisplayEntry>;

const EMPTY_PROVIDER_DISPLAY_MAP: ProviderDisplayMap = new Map();
const EMPTY_PROVIDER_DISPLAY_ATOM = Atom.make<ProviderDisplayMap>(EMPTY_PROVIDER_DISPLAY_MAP).pipe(
  Atom.withLabel("discord-rpc:provider-display:empty"),
);

function sameProviderDisplayMap(left: ProviderDisplayMap, right: ProviderDisplayMap): boolean {
  if (left.size !== right.size) return false;
  for (const [instanceId, leftEntry] of left) {
    const rightEntry = right.get(instanceId);
    if (!rightEntry || leftEntry.displayName !== rightEntry.displayName) return false;
    if (leftEntry.modelNames.size !== rightEntry.modelNames.size) return false;
    for (const [slug, label] of leftEntry.modelNames) {
      if (rightEntry.modelNames.get(slug) !== label) return false;
    }
  }
  return true;
}

// Projects only static provider/model labels so usage-limit and status pushes never re-render Discord RPC.
const environmentProviderDisplayAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const providers = get(serverEnvironment.configValueAtom(environmentId))?.providers;
    const next = new Map<string, ProviderDisplayEntry>();
    if (providers) {
      for (const provider of providers) {
        const modelNames = new Map<string, string>();
        for (const model of provider.models) {
          modelNames.set(model.slug, getTriggerDisplayModelName(model, provider.driver));
        }
        next.set(provider.instanceId, {
          displayName: resolveProviderInstanceDisplayName(provider),
          modelNames,
        });
      }
    }
    const previous = Option.getOrNull(get.self<ProviderDisplayMap>());
    return previous !== null && sameProviderDisplayMap(previous, next) ? previous : next;
  }).pipe(Atom.withLabel(`discord-rpc:provider-display:${environmentId}`)),
);

export interface ActiveDiscordWorkspaceSnapshot {
  readonly activeThreadKey: string | null;
  readonly hasActiveWorkspace: boolean;
  readonly projectName: string | null;
  readonly threadTitle: string | null;
  readonly branch: string | null;
  readonly providerName: string | null;
  readonly modelName: string | null;
  readonly agentStatus: DiscordRpcAgentStatus;
  readonly isSuperProject: boolean;
  readonly superProjectCount: number;
  readonly isEphemeralThread: boolean;
  readonly shellWorkingStartedAtMs: number | null;
}

export type DiscordWorkspacePresenceFields = Pick<
  DiscordRpcPresenceContext,
  | "projectName"
  | "threadTitle"
  | "branch"
  | "providerName"
  | "modelName"
  | "agentStatus"
  | "isSuperProject"
  | "superProjectCount"
  | "isEphemeralThread"
>;

export function buildDiscordPresenceContext(
  fields: DiscordWorkspacePresenceFields,
  signals: {
    readonly isWindowFocused: boolean;
    readonly isUserIdle: boolean;
    readonly threadStartedAtMs: number | null;
    readonly turnStartedAtMs: number | null;
  },
): DiscordRpcPresenceContext {
  return {
    projectName: fields.projectName,
    threadTitle: fields.threadTitle,
    branch: fields.branch,
    providerName: fields.providerName,
    modelName: fields.modelName,
    agentStatus: fields.agentStatus,
    isSuperProject: fields.isSuperProject,
    superProjectCount: fields.superProjectCount,
    isEphemeralThread: fields.isEphemeralThread,
    isWindowFocused: signals.isWindowFocused,
    isUserIdle: signals.isUserIdle,
    sessionStartedAtMs: APP_SESSION_STARTED_AT_MS,
    threadStartedAtMs: signals.threadStartedAtMs,
    turnStartedAtMs: signals.turnStartedAtMs,
  };
}

export function useActiveDiscordWorkspaceSnapshot(): ActiveDiscordWorkspaceSnapshot {
  const { shownTarget } = useShownThreadRouteTarget();
  const shownDraftId = shownTarget?.kind === "draft" ? shownTarget.draftId : null;
  const shownDraftSession = useComposerDraftStore((store) =>
    shownDraftId === null ? null : store.getDraftSession(shownDraftId),
  );
  const shownDraftRedirect = useComposerDraftStore((store) =>
    shownDraftId === null ? null : store.getPromotedDraftRedirect(shownDraftId),
  );

  const activeThreadRef =
    shownTarget?.kind === "server"
      ? shownTarget.threadRef
      : shownDraftSession?.promotedTo != null
        ? shownDraftSession.promotedTo
        : shownDraftRedirect;

  const activeThreadShell = useQuietThreadShell(activeThreadRef);
  const projectRef = activeThreadShell
    ? scopeProjectRef(activeThreadShell.environmentId, activeThreadShell.projectId)
    : shownDraftSession
      ? scopeProjectRef(shownDraftSession.environmentId, shownDraftSession.projectId)
      : null;
  const activeProject = useProject(projectRef);
  const serverConfigs = useServerConfigs();
  const primaryIsScratch =
    activeProject !== null &&
    isScratchProject(
      activeProject,
      serverConfigs.get(activeProject.environmentId)?.scratchWorkspaceRoot,
    );
  const managedProjectIds = activeThreadShell
    ? normalizeManagedProjectIds(activeThreadShell.managedProjectIds, activeThreadShell.projectId)
    : [];
  const isSuperProject = managedProjectIds.length > 0;
  const members =
    activeThreadShell && isSuperProject
      ? superProjectMemberIds(activeThreadShell.projectId, managedProjectIds, primaryIsScratch)
      : [];
  const leadingProject = useProject(
    primaryIsScratch && activeThreadShell && members[0]
      ? scopeProjectRef(activeThreadShell.environmentId, members[0])
      : null,
  );

  const providerDisplayMap = useAtomValue(
    activeThreadShell
      ? environmentProviderDisplayAtom(activeThreadShell.environmentId)
      : EMPTY_PROVIDER_DISPLAY_ATOM,
  );

  const providerInstanceId = activeThreadShell
    ? (activeThreadShell.runtime?.providerInstanceId ?? activeThreadShell.modelSelection.instanceId)
    : null;
  const providerDisplay = providerInstanceId
    ? (providerDisplayMap.get(providerInstanceId) ?? null)
    : null;

  const projectName = (primaryIsScratch ? leadingProject : activeProject)?.title.trim() || null;
  const threadTitle = activeThreadShell?.title.trim() || null;
  const branch = activeThreadShell?.branch?.trim() || shownDraftSession?.branch?.trim() || null;
  const providerName =
    providerDisplay?.displayName ?? activeThreadShell?.runtime?.providerName?.trim() ?? null;
  const modelName = activeThreadShell
    ? (providerDisplay?.modelNames.get(activeThreadShell.modelSelection.model) ??
      (activeThreadShell.modelSelection.model.trim() || null))
    : null;

  const agentStatus: DiscordRpcAgentStatus =
    activeThreadShell === null
      ? shownDraftSession !== null
        ? "idle"
        : "browsing"
      : activeThreadShell.hasPendingApprovals ||
          activeThreadShell.hasPendingUserInput ||
          activeThreadShell.runtime?.status === "waiting"
        ? "waiting"
        : threadRuntimeIsActive(activeThreadShell.runtime)
          ? "working"
          : "idle";

  const superProjectCount = members.length;
  const isEphemeralThread =
    activeThreadShell?.ephemeral === true || shownDraftSession?.ephemeral === true;

  const workingStartedAtIso = activeThreadShell
    ? resolveThreadWorkingStartedAt({
        latestRun: activeThreadShell.latestRun,
        runtime: activeThreadShell.runtime,
      })
    : null;
  const parsedWorkingStartedAt = workingStartedAtIso ? Date.parse(workingStartedAtIso) : Number.NaN;
  const shellWorkingStartedAtMs =
    Number.isFinite(parsedWorkingStartedAt) && parsedWorkingStartedAt > 0
      ? parsedWorkingStartedAt
      : null;

  const activeThreadKey =
    activeThreadRef !== null
      ? scopedThreadKey(activeThreadRef)
      : shownDraftId !== null
        ? `draft:${shownDraftId}`
        : null;

  return {
    activeThreadKey,
    hasActiveWorkspace: activeThreadShell !== null || shownDraftSession !== null,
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
  };
}
