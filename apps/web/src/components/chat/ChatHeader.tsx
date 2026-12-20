import {
  AuthOrchestrationOperateScope,
  normalizeManagedProjectIds,
  type EnvironmentId,
  type ProjectId,
  type ScopedProjectRef,
  type ScopedThreadRef,
  type ThreadId,
} from "@zerocode/contracts";
import { contextMenuSourceOf } from "~/contextMenuSource";
import {
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@zerocode/client-runtime/environment";
import { isScratchProject } from "@zerocode/client-runtime/state/projects";
import { superProjectMemberIds } from "@zerocode/client-runtime/state/super-projects";
import type { EnvironmentProject } from "@zerocode/client-runtime/state/shell";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@zerocode/client-runtime/state/runtime";
import { T, useGT, Var } from "gt-react";
import { ChevronDownIcon, LayersIcon, MessageCircleDashedIcon } from "lucide-react";
import {
  memo,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { isTrailingDoubleClick } from "../Sidebar.logic";
import { Badge } from "../ui/badge";
import { MiddleTruncate } from "../ui/middle-truncate";
import { toastManager } from "../ui/toast";
import { useThreadActionMenu } from "~/hooks/useThreadActionMenu";
import { readLocalApi } from "~/localApi";
import { useProjects, useQuietThreadShell, useServerConfigs } from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import { canShareWithGuestAtom } from "./guestShareAvailability";
import { useAtomValue } from "@effect/atom-react";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { ProjectFavicon } from "../ProjectFavicon";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
  WorkspaceBreadcrumbText,
} from "../WorkspaceBreadcrumb";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { useUiStateStore } from "~/uiStateStore";
import { useClientSettings } from "../../hooks/useSettings";
import { GuestShareIndicator } from "./GuestShareControls";
import { openManageProjectsDialog } from "./managedProjectsDialogState";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

interface ChatHeaderProps {
  activeThreadEnvironmentId: EnvironmentId;
  activeThreadId: ThreadId;
  activeThreadTitle: string;
  activeThreadEphemeral?: boolean | undefined;
  activeThreadLinkOrigin?: string | null | undefined;
  isServerThread: boolean;
  activeProject: EnvironmentProject | null;
  parentThreadLink: { threadId: ThreadId; title: string } | null;
  onOpenThread: (threadId: ThreadId) => void;
  rightPanelOpen: boolean;
  onNewThreadInProject: (projectRef: ScopedProjectRef) => void;
  onKeepEphemeralThread?: (() => void) | undefined;
  onOpenProjectSettings?: (() => void) | undefined;
  onFindInThread?: ((threadRef: ScopedThreadRef) => void) | undefined;
}

function resolveRenameCommit(input: {
  readonly title: string;
  readonly originalTitle: string;
}): { action: "commit"; title: string } | { action: "reject-empty" } | { action: "noop" } {
  const trimmed = input.title.trim();
  if (trimmed.length === 0) return { action: "reject-empty" };
  if (trimmed === input.originalTitle) return { action: "noop" };
  return { action: "commit", title: trimmed };
}

export const ChatHeader = memo(function ChatHeader({
  activeThreadEnvironmentId,
  activeThreadId,
  activeThreadTitle,
  activeThreadEphemeral,
  activeThreadLinkOrigin,
  isServerThread,
  activeProject,
  parentThreadLink,
  onOpenThread,
  rightPanelOpen,
  onNewThreadInProject,
  onKeepEphemeralThread,
  onOpenProjectSettings,
  onFindInThread,
}: ChatHeaderProps) {
  const gt = useGT();
  const activeProjectCwd = activeProject?.workspaceRoot ?? null;
  const interfaceFont = useClientSettings((settings) => settings.fontFamilySans);
  const breadcrumbContainerRef = useRef<HTMLDivElement>(null);
  const [collapseParentTitle, setCollapseParentTitle] = useState(false);
  const activeThreadRef = scopeThreadRef(activeThreadEnvironmentId, activeThreadId);
  const activeThreadKey = scopedThreadKey(activeThreadRef);
  const isKeptSuperProject = useUiStateStore((state) =>
    state.keptSuperProjectThreadKeys.includes(activeThreadKey),
  );
  const canOperateThread = useEnvironmentScope(
    activeThreadEnvironmentId,
    AuthOrchestrationOperateScope,
  );
  const isEphemeral = activeThreadEphemeral === true;
  const activeThreadShell = useQuietThreadShell(isServerThread ? activeThreadRef : null);
  const projects = useProjects();
  const scratchRoot = useServerConfigs().get(activeThreadEnvironmentId)?.scratchWorkspaceRoot;
  const findProject = (id: ProjectId) =>
    projects.find(
      (project) => project.environmentId === activeThreadEnvironmentId && project.id === id,
    );
  const primaryIsScratch = activeProject !== null && isScratchProject(activeProject, scratchRoot);
  const memberIds =
    !isEphemeral &&
    isServerThread &&
    activeThreadShell !== null &&
    activeThreadShell.lineage.relationshipToParent !== "subagent"
      ? superProjectMemberIds(
          activeThreadShell.projectId,
          normalizeManagedProjectIds(
            activeThreadShell.managedProjectIds,
            activeThreadShell.projectId,
          ).filter((id) => {
            const project = findProject(id);
            return !project || !isScratchProject(project, scratchRoot);
          }),
          primaryIsScratch,
        )
      : [];
  const breadcrumbProject =
    primaryIsScratch && memberIds[0] ? findProject(memberIds[0]) : activeProject;
  const activeProjectName =
    primaryIsScratch && memberIds.length === 0 ? gt("No project") : breadcrumbProject?.title;
  const showKeptSuperProjectBadge =
    memberIds.length === 1 && (primaryIsScratch || isKeptSuperProject);
  const managedProjectNames = memberIds.slice(1).map((id) => findProject(id)?.title ?? id);
  const canShareWithGuest = useAtomValue(canShareWithGuestAtom(activeThreadEnvironmentId));
  const updateThreadMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const [renaming, setRenaming] = useState<{
    threadId: ThreadId;
    environmentId: EnvironmentId;
    title: string;
  } | null>(null);
  if (
    renaming !== null &&
    (renaming.threadId !== activeThreadId ||
      renaming.environmentId !== activeThreadEnvironmentId ||
      !canOperateThread)
  ) {
    setRenaming(null);
  }
  const renamingTitle =
    canOperateThread &&
    renaming?.threadId === activeThreadId &&
    renaming.environmentId === activeThreadEnvironmentId
      ? renaming.title
      : null;
  const isRenamingTitle = renamingTitle !== null;
  // oxlint-disable-next-line zerocode/no-unreasoned-state-sync -- measures the breadcrumb list DOM via ResizeObserver, a frame and font loads to collapse the parent title
  useEffect(() => {
    const list = breadcrumbContainerRef.current?.querySelector("ol");
    if (!list || !parentThreadLink) return;
    const measure = () => {
      const gap = Number.parseFloat(getComputedStyle(list).columnGap) || 0;
      const width = Array.from(list.children).reduce(
        (total, item) => {
          const label = item.querySelector('[data-slot="workspace-breadcrumb-text"]');
          const ellipsis = item.querySelector("[data-parent-breadcrumb-ellipsis]");
          return (
            total +
            (item.firstElementChild?.getBoundingClientRect().width ?? 0) +
            (label && getComputedStyle(label).maxWidth === "none"
              ? label.scrollWidth - label.clientWidth
              : 0) -
            (ellipsis?.getBoundingClientRect().width ?? 0)
          );
        },
        gap * (list.children.length - 1),
      );
      setCollapseParentTitle(width > list.clientWidth);
    };
    measure();
    const frame = requestAnimationFrame(measure);
    document.fonts.addEventListener("loadingdone", measure);
    const stopObserving = observeResize(list, measure);
    return () => {
      cancelAnimationFrame(frame);
      document.fonts.removeEventListener("loadingdone", measure);
      stopObserving();
    };
  }, [
    // Title, font and rename changes resize the breadcrumb text without resizing the list, so it re-measures.
    activeProjectName,
    activeThreadTitle,
    isEphemeral,
    parentThreadLink,
    interfaceFont,
    isRenamingTitle,
    managedProjectNames.length,
    showKeptSuperProjectBadge,
  ]);
  const renameCommittedRef = useRef(false);
  const startRename = () => {
    if (
      !isServerThread ||
      !readEnvironmentScope(activeThreadEnvironmentId, AuthOrchestrationOperateScope)
    )
      return;
    renameCommittedRef.current = false;
    setRenaming({
      environmentId: activeThreadEnvironmentId,
      threadId: activeThreadId,
      title: activeThreadTitle,
    });
  };
  const commitRename = (title: string) => {
    setRenaming(null);
    if (!readEnvironmentScope(activeThreadEnvironmentId, AuthOrchestrationOperateScope)) return;
    const resolution = resolveRenameCommit({
      title,
      originalTitle: renamingTitle ?? activeThreadTitle,
    });
    if (resolution.action === "reject-empty") {
      toastManager.add({ type: "warning", title: gt("Thread title cannot be empty") });
      return;
    }
    if (resolution.action === "noop") return;
    void updateThreadMetadata({
      environmentId: activeThreadEnvironmentId,
      input: { threadId: activeThreadId, title: resolution.title },
    }).then((result) => {
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: gt("Failed to rename thread"),
          description: error instanceof Error ? error.message : gt("An error occurred."),
        });
      }
    });
  };
  const { openMenu, closeMenu } = useThreadActionMenu({
    threadRef: isServerThread ? activeThreadRef : null,
    projectCwd: activeProjectCwd,
    onStartRename: startRename,
    onFind: onFindInThread,
    canShareWithGuest,
  });
  const openMenuFromTitle = (event: ReactMouseEvent<HTMLButtonElement>) => {
    if (isTrailingDoubleClick(event.detail)) return;
    const rect = event.currentTarget.getBoundingClientRect();
    openMenu({ x: rect.left, y: rect.bottom + 4 }, contextMenuSourceOf(event));
  };
  // A native menu takes the second click, so only the in-page menu lets a double-click reach here.
  const handleTitleDoubleClick = (event: ReactMouseEvent) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if ((event.target as HTMLElement).closest("[data-thread-title-chevron]") !== null) return;
    closeMenu();
    startRename();
  };
  const handleHeaderContextMenu = (event: ReactMouseEvent) => {
    if (renamingTitle !== null) return;
    if (!isServerThread && (isEphemeral || onOpenProjectSettings === undefined)) return;
    event.preventDefault();
    if (!isServerThread) {
      const api = readLocalApi();
      if (!api) return;
      void api.contextMenu
        .show(
          [{ id: "project-settings", label: gt("Project settings"), icon: "settings" }],
          { x: event.clientX, y: event.clientY },
          contextMenuSourceOf(event),
        )
        .then((action) => {
          if (action === "project-settings") onOpenProjectSettings?.();
        });
      return;
    }
    openMenu({ x: event.clientX, y: event.clientY }, contextMenuSourceOf(event));
  };
  const handleRenameKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter") {
      renameCommittedRef.current = true;
      commitRename(event.currentTarget.value);
    } else if (event.key === "Escape") {
      event.preventDefault();
      renameCommittedRef.current = true;
      setRenaming(null);
    }
  };
  return (
    <div
      ref={breadcrumbContainerRef}
      className={cn(
        "flex min-w-0 flex-1 items-center gap-2 sm:gap-3",
        rightPanelOpen ? "pr-10" : "pr-24",
      )}
      onContextMenu={handleHeaderContextMenu}
    >
      <WorkspaceBreadcrumb
        ariaLabel={gt("Thread breadcrumb")}
        className="flex-1 overflow-clip [overflow-clip-margin:2px]"
      >
        {breadcrumbProject && !isEphemeral ? (
          <>
            <WorkspaceBreadcrumbItem className="shrink">
              <SharedTooltipTrigger
                render={
                  <button
                    type="button"
                    aria-label={gt("New thread in {project}", { project: activeProjectName })}
                    onClick={() =>
                      onNewThreadInProject(
                        scopeProjectRef(activeThreadEnvironmentId, breadcrumbProject.id),
                      )
                    }
                    className="inline-flex min-w-0 max-w-full cursor-pointer items-center gap-1.5 rounded-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  />
                }
                label={
                  <>
                    <T>
                      New thread in <Var>{activeProjectName}</Var>
                    </T>
                  </>
                }
              >
                <ProjectFavicon project={breadcrumbProject} className="size-3.5" />
                <MiddleTruncate
                  data-slot="workspace-breadcrumb-text"
                  value={activeProjectName ?? ""}
                  showTitle={false}
                  variant="cap-aligned"
                />
              </SharedTooltipTrigger>
            </WorkspaceBreadcrumbItem>
            <WorkspaceBreadcrumbSeparator>
              <WorkspaceBreadcrumbText>/</WorkspaceBreadcrumbText>
            </WorkspaceBreadcrumbSeparator>
          </>
        ) : null}
        {parentThreadLink ? (
          <>
            <WorkspaceBreadcrumbItem>
              <SharedTooltipTrigger
                render={
                  <button
                    type="button"
                    aria-label={gt("Open parent thread: {title}", {
                      title: parentThreadLink.title,
                    })}
                    onClick={() => onOpenThread(parentThreadLink.threadId)}
                    className="inline-flex min-w-0 max-w-full cursor-pointer items-center rounded-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  />
                }
                label={parentThreadLink.title}
              >
                <WorkspaceBreadcrumbText
                  aria-hidden
                  className={collapseParentTitle ? "w-0" : undefined}
                >
                  {parentThreadLink.title}
                </WorkspaceBreadcrumbText>
                {collapseParentTitle ? (
                  <span aria-hidden data-parent-breadcrumb-ellipsis>
                    ...
                  </span>
                ) : null}
              </SharedTooltipTrigger>
            </WorkspaceBreadcrumbItem>
            <WorkspaceBreadcrumbSeparator>
              <WorkspaceBreadcrumbText>/</WorkspaceBreadcrumbText>
            </WorkspaceBreadcrumbSeparator>
          </>
        ) : null}
        <WorkspaceBreadcrumbItem current className="min-w-10 flex-1 gap-2">
          {renamingTitle !== null ? (
            <input
              autoFocus
              dir="auto"
              aria-label={gt("Thread title")}
              className="min-w-0 flex-1 rounded-sm bg-transparent text-sm font-medium text-foreground outline-none ring-1 ring-inset ring-ring/50 focus:ring-ring"
              defaultValue={renamingTitle}
              onBlur={(event) => {
                if (renameCommittedRef.current) return;
                if (
                  event.relatedTarget instanceof HTMLElement &&
                  event.relatedTarget.closest("button")
                ) {
                  setRenaming(null);
                  return;
                }
                commitRename(event.currentTarget.value);
              }}
              onFocus={(event) => event.currentTarget.select()}
              onKeyDown={handleRenameKeyDown}
            />
          ) : isServerThread ? (
            <SharedTooltipTrigger
              render={
                <button
                  type="button"
                  aria-label={gt("Thread actions for {title}", { title: activeThreadTitle })}
                  aria-haspopup="menu"
                  onClick={openMenuFromTitle}
                  onDoubleClick={canOperateThread ? handleTitleDoubleClick : undefined}
                  className="group/thread-title inline-flex min-w-0 max-w-full cursor-pointer items-center gap-1 rounded-sm text-left focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                />
              }
              label={activeThreadTitle}
            >
              <h2 className="min-w-0" dir={textDirection(activeThreadTitle)}>
                <WorkspaceBreadcrumbText>{activeThreadTitle}</WorkspaceBreadcrumbText>
              </h2>
              <ChevronDownIcon
                aria-hidden
                data-thread-title-chevron
                className="size-3.5 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover/thread-title:opacity-100 group-focus-visible/thread-title:opacity-100"
              />
            </SharedTooltipTrigger>
          ) : (
            <SharedTooltipTrigger
              render={
                <h2
                  aria-label={activeThreadTitle}
                  className="min-w-0"
                  dir={textDirection(activeThreadTitle)}
                />
              }
              label={activeThreadTitle}
            >
              <WorkspaceBreadcrumbText>{activeThreadTitle}</WorkspaceBreadcrumbText>
            </SharedTooltipTrigger>
          )}
          {renamingTitle === null &&
          (managedProjectNames.length > 0 || showKeptSuperProjectBadge) ? (
            <SharedTooltipTrigger
              render={
                <Badge
                  variant="secondary"
                  size="sm"
                  data-testid="chat-header-managed-projects-badge"
                  render={
                    canOperateThread ? (
                      <button
                        type="button"
                        aria-label={
                          managedProjectNames.length > 0
                            ? gt(
                                "{count, plural, one {Manage {count} additional project: {projects}} other {Manage {count} additional projects: {projects}}}",
                                {
                                  count: managedProjectNames.length,
                                  projects: managedProjectNames.join(", "),
                                },
                              )
                            : gt("Manage Super Project (1 project)")
                        }
                        onClick={() => openManageProjectsDialog(activeThreadRef)}
                      />
                    ) : undefined
                  }
                />
              }
              label={
                managedProjectNames.length > 0 ? (
                  canOperateThread ? (
                    <T>
                      Managed projects: <Var>{managedProjectNames.join(", ")}</Var>. Click to
                      manage.
                    </T>
                  ) : (
                    <T>
                      Managed projects: <Var>{managedProjectNames.join(", ")}</Var>
                    </T>
                  )
                ) : canOperateThread ? (
                  <T>Super Project (1 project). Click to manage.</T>
                ) : (
                  <T>Super Project (1 project)</T>
                )
              }
            >
              <LayersIcon aria-hidden="true" />
              <span>{managedProjectNames.length > 0 ? `+${managedProjectNames.length}` : "1"}</span>
            </SharedTooltipTrigger>
          ) : null}
          {renamingTitle === null && activeThreadEphemeral ? (
            <SharedTooltipTrigger
              render={
                isServerThread && canOperateThread && onKeepEphemeralThread ? (
                  <button
                    type="button"
                    data-testid="chat-header-ephemeral-badge"
                    onClick={onKeepEphemeralThread}
                    className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full border border-dashed border-border/90 bg-muted/45 px-2 py-0.5 text-2xs font-medium text-muted-foreground transition-colors hover:border-foreground/35 hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  />
                ) : (
                  <span
                    data-testid="chat-header-ephemeral-badge"
                    className="inline-flex shrink-0 items-center gap-1 rounded-full border border-dashed border-border/90 bg-muted/45 px-2 py-0.5 text-2xs font-medium text-muted-foreground"
                  />
                )
              }
              label={
                isServerThread && canOperateThread ? (
                  <T>Deletes when you leave this chat. Click to keep permanently.</T>
                ) : (
                  <T>Deletes when you leave this chat.</T>
                )
              }
            >
              <MessageCircleDashedIcon aria-hidden="true" className="size-3 shrink-0" />
              <span>
                <T>Ephemeral</T>
              </span>
            </SharedTooltipTrigger>
          ) : null}
          {renamingTitle === null && activeThreadLinkOrigin ? (
            <SharedTooltipTrigger
              render={<Badge variant="info" size="sm" />}
              label={
                <>
                  <T>
                    Started by an agent on <Var>{activeThreadLinkOrigin}</Var> through a linked
                    environment.
                  </T>
                </>
              }
            >
              <T>
                From <Var>{activeThreadLinkOrigin}</Var>
              </T>
            </SharedTooltipTrigger>
          ) : null}
        </WorkspaceBreadcrumbItem>
      </WorkspaceBreadcrumb>
      {isServerThread ? <GuestShareIndicator threadRef={activeThreadRef} /> : null}
    </div>
  );
});
