import { thrownErrorMessage } from "@zerocode/client-runtime/errors";
import { scopeThreadRef, scopedThreadKey } from "@zerocode/client-runtime/environment";
import { isScratchProject } from "@zerocode/client-runtime/state/projects";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@zerocode/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  normalizeManagedProjectIds,
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
} from "@zerocode/contracts";
import { msg, T, useGT } from "gt-react";
import { FolderIcon, LayersIcon, Trash2Icon, XIcon } from "lucide-react";
import { useState } from "react";

import { m } from "~/i18n/messages";
import { useProjects, useQuietThreadShell, useServerConfigs } from "~/state/entities";
import { useEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { useUiStateStore } from "~/uiStateStore";
import { ProjectFavicon } from "../ProjectFavicon";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
} from "./threadDetailsPanelStyles";
import {
  formatShortWorkspacePath,
  openManageProjectsDialog,
  openSuperProjectDissolveDialog,
} from "./managedProjectsDialogState";

interface ThreadManagedProjectsSectionProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
}

export function ThreadManagedProjectsSection(props: ThreadManagedProjectsSectionProps) {
  const gt = useGT();
  const threadRef = scopeThreadRef(props.environmentId, props.threadId);
  const threadKey = scopedThreadKey(threadRef);
  const thread = useQuietThreadShell(threadRef);
  const isKeptSuperProject = useUiStateStore((state) =>
    state.keptSuperProjectThreadKeys.includes(threadKey),
  );
  const projects = useProjects();
  const serverConfig = useServerConfigs().get(props.environmentId);
  const canOperate = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const setManagedProjects = useOrchestrationCommand(threadEnvironment.setManagedProjects, {
    reportFailure: false,
  });
  const [detachingId, setDetachingId] = useState<ProjectId | null>(null);

  if (thread === null || thread.lineage?.relationshipToParent === "subagent") {
    return null;
  }

  const managedIds = normalizeManagedProjectIds(thread.managedProjectIds, props.projectId);
  const environmentProjects = projects.filter(
    (project) => project.environmentId === props.environmentId,
  );
  const hasOtherEligibleProject = environmentProjects.some(
    (candidate) =>
      candidate.id !== props.projectId &&
      candidate.archivedAt == null &&
      !isScratchProject(candidate, serverConfig?.scratchWorkspaceRoot),
  );

  if (managedIds.length === 0) {
    if (isKeptSuperProject) {
      const primaryProject =
        environmentProjects.find((project) => project.id === props.projectId) ?? null;
      const primaryDisplayName = primaryProject
        ? primaryProject.isScratch ||
          isScratchProject(primaryProject, serverConfig?.scratchWorkspaceRoot)
          ? gt("No project")
          : primaryProject.title
        : props.projectId;
      const primaryWorkspaceRoot = primaryProject?.workspaceRoot ?? null;
      return (
        <ThreadDetailsSection
          headingId="thread-details-managed-projects-heading"
          title={gt("Super Project")}
          actions={
            canOperate ? (
              <ThreadDetailsControl
                size="sm"
                variant="ghost"
                part="meta"
                data-testid="thread-details-manage-projects-button"
                onClick={() => openManageProjectsDialog(threadRef)}
              >
                <T context="verb, manage projects">Manage</T>
              </ThreadDetailsControl>
            ) : undefined
          }
        >
          <div className="flex flex-col gap-0.5" data-testid="thread-details-managed-projects-list">
            <div
              data-testid="thread-details-managed-project-row"
              className="group/managed-project-detail flex min-h-8 min-w-0 items-center gap-2 rounded-lg px-2.5 py-1 hover:bg-black/[0.035] dark:hover:bg-white/[0.08]"
            >
              {primaryProject ? (
                <ProjectFavicon project={primaryProject} className="size-4 shrink-0" />
              ) : (
                <FolderIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
              )}
              <div className="min-w-0 flex-1">
                <div className="truncate text-xs font-medium text-foreground/85">
                  {primaryDisplayName}
                </div>
                {primaryWorkspaceRoot ? (
                  <SharedTooltipTrigger
                    render={<div className="truncate text-2xs text-muted-foreground" />}
                    label={primaryWorkspaceRoot}
                  >
                    {formatShortWorkspacePath(primaryWorkspaceRoot)}
                  </SharedTooltipTrigger>
                ) : null}
              </div>
              <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground">
                <T>Primary</T>
              </span>
            </div>
            {canOperate ? (
              <ThreadDetailsControl
                size="sm"
                variant="ghost"
                part="row"
                tone="destructive"
                data-testid="thread-details-delete-super-project-button"
                onClick={() =>
                  openSuperProjectDissolveDialog({
                    threadRef,
                    removedProjectIds: [],
                    remainingProjectId: props.projectId,
                    removingPrimary: false,
                    initialStep: "delete-disposition",
                  })
                }
              >
                <Trash2Icon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
                <span className={THREAD_DETAILS_PANEL_LABEL_CLASS}>
                  <T>Delete Super Project</T>
                </span>
              </ThreadDetailsControl>
            ) : null}
          </div>
        </ThreadDetailsSection>
      );
    }
    if (!hasOtherEligibleProject || !canOperate) {
      return null;
    }
    return (
      <ThreadDetailsSection
        headingId="thread-details-managed-projects-heading"
        title={gt("Managed projects")}
        showHeading={false}
      >
        <div className="flex flex-col">
          <ThreadDetailsControl
            size="sm"
            variant="ghost"
            part="row"
            tone="muted"
            data-testid="thread-details-manage-projects-button"
            onClick={() => openManageProjectsDialog(threadRef)}
          >
            <LayersIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
            <span className={THREAD_DETAILS_PANEL_LABEL_CLASS}>
              <T>Manage projects</T>
            </span>
          </ThreadDetailsControl>
        </div>
      </ThreadDetailsSection>
    );
  }

  const handleDetach = async (projectIdToRemove: ProjectId) => {
    if (detachingId !== null) return;
    if (managedIds.length === 1) {
      openSuperProjectDissolveDialog({
        threadRef,
        removedProjectIds: [projectIdToRemove],
        remainingProjectId: props.projectId,
        removingPrimary: false,
        initialStep: "keep-or-delete",
      });
      return;
    }
    setDetachingId(projectIdToRemove);
    const nextIds = managedIds.filter((id) => id !== projectIdToRemove);
    const result = await setManagedProjects({
      environmentId: props.environmentId,
      input: {
        threadId: props.threadId,
        managedProjectIds: nextIds,
      },
    });
    setDetachingId(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Could not remove project")),
          description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
        }),
      );
    }
  };

  const projectById = new Map(environmentProjects.map((project) => [project.id, project] as const));

  return (
    <ThreadDetailsSection
      headingId="thread-details-managed-projects-heading"
      title={gt("Managed projects")}
      actions={
        canOperate ? (
          <ThreadDetailsControl
            size="sm"
            variant="ghost"
            part="meta"
            data-testid="thread-details-manage-projects-button"
            onClick={() => openManageProjectsDialog(threadRef)}
          >
            <T context="verb, manage projects">Manage</T>
          </ThreadDetailsControl>
        ) : undefined
      }
    >
      <div className="flex flex-col gap-0.5" data-testid="thread-details-managed-projects-list">
        {managedIds.map((managedId) => {
          const managedProject = projectById.get(managedId) ?? null;
          const displayName = managedProject
            ? managedProject.isScratch ||
              isScratchProject(managedProject, serverConfig?.scratchWorkspaceRoot)
              ? gt("No project")
              : managedProject.title
            : managedId;
          const workspaceRoot = managedProject?.workspaceRoot ?? null;
          return (
            <div
              key={managedId}
              data-testid="thread-details-managed-project-row"
              className="group/managed-project-detail flex min-h-8 min-w-0 items-center gap-2 rounded-lg px-2.5 py-1 hover:bg-black/[0.035] dark:hover:bg-white/[0.08]"
            >
              {managedProject ? (
                <ProjectFavicon project={managedProject} className="size-4 shrink-0" />
              ) : (
                <FolderIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
              )}
              <div className="min-w-0 flex-1">
                <div className="truncate text-xs font-medium text-foreground/85">{displayName}</div>
                {workspaceRoot ? (
                  <SharedTooltipTrigger
                    render={<div className="truncate text-2xs text-muted-foreground" />}
                    label={workspaceRoot}
                  >
                    {formatShortWorkspacePath(workspaceRoot)}
                  </SharedTooltipTrigger>
                ) : null}
              </div>
              {canOperate ? (
                <SharedTooltipTrigger
                  render={
                    <ThreadDetailsControl
                      size="sm"
                      variant="ghost"
                      part="icon"
                      tone="muted"
                      disabled={detachingId !== null}
                      aria-label={gt("Remove {project} from thread", { project: displayName })}
                      onClick={() => void handleDetach(managedId)}
                    />
                  }
                  label={<T>Remove project from thread</T>}
                >
                  <XIcon className="size-3.5" aria-hidden />
                </SharedTooltipTrigger>
              ) : null}
            </div>
          );
        })}
      </div>
    </ThreadDetailsSection>
  );
}
