import { thrownErrorMessage } from "@zerocode/client-runtime/errors";
import { scopeThreadRef, scopedThreadKey } from "@zerocode/client-runtime/environment";
import { isScratchProject } from "@zerocode/client-runtime/state/projects";
import { superProjectMemberIds } from "@zerocode/client-runtime/state/super-projects";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@zerocode/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  normalizeManagedProjectIds,
  type EditorId,
  type EnvironmentId,
  type ProjectId,
  type ResolvedKeybindingsConfig,
  type ThreadId,
} from "@zerocode/contracts";
import { msg, T, useGT } from "gt-react";
import { FolderIcon, LayersIcon, Trash2Icon, XIcon } from "lucide-react";
import { useState } from "react";

import { useSidebarProjectGroups } from "~/hooks/useSidebarProjectGroups";
import { m } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import { useProjects, useQuietThreadShell, useServerConfigs } from "~/state/entities";
import { useEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { useUiStateStore } from "~/uiStateStore";
import { ProjectFavicon } from "../ProjectFavicon";
import { Collapsible, CollapsiblePanel } from "../ui/collapsible";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { OpenInPicker } from "./OpenInPicker";
import { ThreadDetailsControl, ThreadDetailsMoreButton } from "./ThreadDetailsControl";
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

const EMPTY_KEYBINDINGS: ResolvedKeybindingsConfig = [];
const THREAD_MANAGED_PROJECTS_VISIBLE = 4;

interface ThreadManagedProjectsSectionProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly primaryIsScratch?: boolean;
  readonly availableEditors?: ReadonlyArray<EditorId> | undefined;
  readonly keybindings?: ResolvedKeybindingsConfig | undefined;
  readonly showOpenInPicker?: boolean | undefined;
  readonly primaryCwd?: string | null | undefined;
}

export function ThreadManagedProjectsSection(props: ThreadManagedProjectsSectionProps) {
  const gt = useGT();
  const threadRef = scopeThreadRef(props.environmentId, props.threadId);
  const threadKey = scopedThreadKey(threadRef);
  const thread = useQuietThreadShell(threadRef);
  const isKeptSuperProject = useUiStateStore((state) =>
    state.keptSuperProjectThreadKeys.includes(threadKey),
  );
  const sidebarProjectScopeKeys = useUiStateStore((state) => state.sidebarProjectScopeKeys);
  const setSidebarProjectScopeKeys = useUiStateStore((state) => state.setSidebarProjectScopeKeys);
  const projects = useProjects();
  const projectGroups = useSidebarProjectGroups();
  const serverConfig = useServerConfigs().get(props.environmentId);
  const canOperate = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const setManagedProjects = useOrchestrationCommand(threadEnvironment.setManagedProjects, {
    reportFailure: false,
  });
  const [detachingId, setDetachingId] = useState<ProjectId | null>(null);
  const [expandedThreadKey, setExpandedThreadKey] = useState<string | null>(null);

  if (thread === null || thread.lineage?.relationshipToParent === "subagent") {
    return null;
  }

  const environmentProjects = projects.filter(
    (project) => project.environmentId === props.environmentId,
  );
  const projectById = new Map(environmentProjects.map((project) => [project.id, project] as const));
  const isScratch = (id: ProjectId) => {
    const project = projectById.get(id);
    return project !== undefined && isScratchProject(project, serverConfig?.scratchWorkspaceRoot);
  };
  const primaryIsScratch = props.primaryIsScratch ?? isScratch(props.projectId);
  const managedIds = normalizeManagedProjectIds(thread.managedProjectIds, props.projectId).filter(
    (id) => !isScratch(id),
  );
  const memberIds = superProjectMemberIds(props.projectId, managedIds, primaryIsScratch);
  const projectGroupByMemberKey = new Map(
    projectGroups.flatMap((group) =>
      group.memberProjectRefs.map(
        (ref) => [`${ref.environmentId}:${ref.projectId}`, group] as const,
      ),
    ),
  );
  const hasOtherEligibleProject = environmentProjects.some(
    (candidate) =>
      candidate.id !== props.projectId &&
      candidate.archivedAt == null &&
      !isScratchProject(candidate, serverConfig?.scratchWorkspaceRoot),
  );

  const handleDetach = async (projectIdToRemove: ProjectId) => {
    if (detachingId !== null) return;
    if (!primaryIsScratch && managedIds.length === 1) {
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
    if (result._tag === "Success" && primaryIsScratch && nextIds.length === 0) {
      useUiStateStore.getState().unmarkSuperProjectKept(threadKey);
    }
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

  const renderProjectRow = (projectId: ProjectId) => {
    const isPrimary = projectId === memberIds[0];
    const isRoot = projectId === props.projectId;
    const project = projectById.get(projectId) ?? null;
    const displayName = project?.title ?? projectId;
    const workspaceRoot = project?.workspaceRoot ?? null;
    const openInCwd = isRoot ? (props.primaryCwd ?? workspaceRoot) : workspaceRoot;
    const canShowOpenIn =
      props.showOpenInPicker === true &&
      props.availableEditors !== undefined &&
      openInCwd !== null &&
      openInCwd.trim().length > 0;
    const projectGroup = projectGroupByMemberKey.get(`${props.environmentId}:${projectId}`) ?? null;
    const canFilter = projectGroup !== null && !projectGroup.archived;
    const isFiltered =
      canFilter &&
      sidebarProjectScopeKeys.length === 1 &&
      sidebarProjectScopeKeys[0] === projectGroup.projectKey;

    return (
      <div
        key={projectId}
        data-testid="thread-details-managed-project-row"
        data-managed-project-id={projectId}
        data-super-project-member={isPrimary ? "primary" : "managed"}
        data-filtered={isFiltered ? "true" : undefined}
        className={cn(
          "group/managed-project-detail flex min-h-8 min-w-0 items-center gap-1 rounded-lg pr-1 transition-colors hover:bg-black/[0.035] dark:hover:bg-white/[0.08]",
          isFiltered && "bg-primary/10 hover:bg-primary/15 dark:hover:bg-primary/15",
        )}
      >
        <SharedTooltipTrigger
          disabled={!canFilter}
          label={
            isFiltered
              ? gt("Show all projects")
              : gt("Filter sidebar to {project}", { project: displayName })
          }
          render={
            <button
              type="button"
              disabled={!canFilter}
              aria-pressed={canFilter ? isFiltered : undefined}
              onClick={() => {
                if (!projectGroup || projectGroup.archived) return;
                setSidebarProjectScopeKeys(isFiltered ? [] : [projectGroup.projectKey]);
              }}
              className={cn(
                "flex min-h-8 min-w-0 flex-1 items-center gap-2 rounded-lg px-2.5 py-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                canFilter ? "cursor-pointer" : "cursor-default",
              )}
            />
          }
        >
          {project ? (
            <ProjectFavicon project={project} className="size-4 shrink-0" />
          ) : (
            <FolderIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
          )}
          <span className="min-w-0 flex-1">
            <span className="block truncate text-xs font-medium text-foreground/85">
              {displayName}
            </span>
            {workspaceRoot ? (
              <SharedTooltipTrigger
                render={<span className="block truncate text-2xs text-muted-foreground" />}
                label={workspaceRoot}
              >
                {formatShortWorkspacePath(workspaceRoot)}
              </SharedTooltipTrigger>
            ) : null}
          </span>
          {isPrimary ? (
            <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground">
              <T>Primary</T>
            </span>
          ) : null}
        </SharedTooltipTrigger>
        {canShowOpenIn || (!isRoot && canOperate) ? (
          <div className="flex shrink-0 items-center gap-0.5">
            {canShowOpenIn && props.availableEditors ? (
              <OpenInPicker
                presentation="icon-menu"
                displayMode="panel"
                environmentId={props.environmentId}
                keybindings={props.keybindings ?? EMPTY_KEYBINDINGS}
                availableEditors={props.availableEditors}
                openInCwd={openInCwd}
                enableShortcut={false}
                targetLabel={displayName}
                triggerTestId="thread-details-managed-project-open-in"
              />
            ) : null}
            {!isRoot && canOperate ? (
              <SharedTooltipTrigger
                render={
                  <ThreadDetailsControl
                    size="sm"
                    variant="ghost"
                    part="icon"
                    tone="muted"
                    disabled={detachingId !== null}
                    aria-label={gt("Remove {project} from thread", { project: displayName })}
                    onClick={() => void handleDetach(projectId)}
                  />
                }
                label={<T>Remove project from thread</T>}
              >
                <XIcon className="size-3.5" aria-hidden />
              </SharedTooltipTrigger>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  };

  if (managedIds.length === 0) {
    if (isKeptSuperProject && !primaryIsScratch) {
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
            {renderProjectRow(props.projectId)}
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

  const visibleManagedIds = memberIds.slice(0, THREAD_MANAGED_PROJECTS_VISIBLE);
  const overflowManagedIds = memberIds.slice(THREAD_MANAGED_PROJECTS_VISIBLE);
  const showAllManaged = expandedThreadKey === threadKey;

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
      <div className="flex flex-col" data-testid="thread-details-managed-projects-list">
        <div className="flex flex-col gap-0.5">{visibleManagedIds.map(renderProjectRow)}</div>
        {overflowManagedIds.length > 0 ? (
          <>
            <Collapsible open={showAllManaged}>
              <CollapsiblePanel>
                <div
                  data-thread-details-managed-projects-overflow
                  className="flex flex-col gap-0.5 pt-0.5 transition-transform duration-240 ease-drawer motion-reduce:transition-none [[data-starting-style]>&]:-translate-y-1.5 [[data-ending-style]>&]:-translate-y-1 [[data-open][data-ending-style]>&]:translate-y-0"
                >
                  {overflowManagedIds.map(renderProjectRow)}
                </div>
              </CollapsiblePanel>
            </Collapsible>
            <div className="pt-0.5">
              <ThreadDetailsMoreButton
                expanded={showAllManaged}
                remaining={overflowManagedIds.length}
                onToggle={() => setExpandedThreadKey(showAllManaged ? null : threadKey)}
              />
            </div>
          </>
        ) : null}
      </div>
    </ThreadDetailsSection>
  );
}
