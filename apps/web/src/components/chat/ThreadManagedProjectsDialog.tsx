import { thrownErrorMessage } from "@zerocode/client-runtime/errors";
import { scopedThreadKey } from "@zerocode/client-runtime/environment";
import { isScratchProject } from "@zerocode/client-runtime/state/projects";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@zerocode/client-runtime/state/runtime";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@zerocode/client-runtime/state/shell";
import {
  AuthOrchestrationOperateScope,
  normalizeManagedProjectIds,
  type ProjectId,
  type ScopedThreadRef,
  THREAD_MANAGED_PROJECTS_MAX,
} from "@zerocode/contracts";
import { useAtomValue } from "@effect/atom-react";
import { msg, T, useGT, Var } from "gt-react";
import { FolderIcon } from "lucide-react";
import { useRef, useState } from "react";

import { m } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useProjects, useServerConfigs, useThreadShell } from "~/state/entities";
import { useEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { useUiStateStore } from "~/uiStateStore";
import { ProjectFavicon } from "../ProjectFavicon";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  formatShortWorkspacePath,
  manageProjectsDialogThreadAtom,
  openSuperProjectDissolveDialog,
} from "./managedProjectsDialogState";

function sameProjectIdOrder(
  left: ReadonlyArray<ProjectId>,
  right: ReadonlyArray<ProjectId>,
): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

interface ManagedProjectCandidate {
  readonly id: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string | null;
  readonly archived: boolean;
  readonly project: EnvironmentProject | null;
}

export function ThreadManagedProjectsDialogHost() {
  const threadRef = useAtomValue(manageProjectsDialogThreadAtom);
  const thread = useThreadShell(threadRef);
  if (threadRef === null || thread === null || thread.lineage.relationshipToParent === "subagent") {
    return null;
  }
  return (
    <ThreadManagedProjectsDialog
      key={scopedThreadKey(threadRef)}
      open
      threadRef={threadRef}
      thread={thread}
      onOpenChange={(open) => {
        if (!open) appAtomRegistry.set(manageProjectsDialogThreadAtom, null);
      }}
    />
  );
}

function ThreadManagedProjectsDialog(props: {
  readonly open: boolean;
  readonly threadRef: ScopedThreadRef;
  readonly thread: EnvironmentThreadShell;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const { open, threadRef, thread, onOpenChange } = props;
  const gt = useGT();
  const projects = useProjects();
  const serverConfig = useServerConfigs().get(threadRef.environmentId);
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const setManagedProjects = useOrchestrationCommand(threadEnvironment.setManagedProjects, {
    reportFailure: false,
  });
  const searchInputRef = useRef<HTMLInputElement>(null);
  const submittingRef = useRef(false);

  const environmentProjects = projects.filter(
    (project) => project.environmentId === threadRef.environmentId,
  );
  const scratchIds = new Set(
    environmentProjects
      .filter((project) => isScratchProject(project, serverConfig?.scratchWorkspaceRoot))
      .map((project) => project.id),
  );
  const primaryIsScratch = scratchIds.has(thread.projectId);
  const initialIds = normalizeManagedProjectIds(thread.managedProjectIds, thread.projectId).filter(
    (id) => !scratchIds.has(id),
  );
  const [draftIds, setSelectedIds] = useState<ReadonlyArray<ProjectId>>(() => initialIds);
  const selectedIds = draftIds.filter((id) => !scratchIds.has(id));
  const [query, setQuery] = useState("");
  const [pending, setPending] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const initialSelectedSet = new Set(initialIds);
  const selectedSet = new Set(selectedIds);
  const projectById = new Map(environmentProjects.map((project) => [project.id, project] as const));
  const primaryId = primaryIsScratch ? selectedIds[0] : thread.projectId;
  const primaryProject = primaryId ? projectById.get(primaryId) : undefined;
  const primaryProjectTitle = primaryProject?.title ?? primaryId;
  const eligibleProjects = environmentProjects
    .filter((project) => {
      if (project.id === thread.projectId || scratchIds.has(project.id)) return false;
      const wasAttached = initialSelectedSet.has(project.id);
      if (project.archivedAt != null && !wasAttached) return false;
      return true;
    })
    .toSorted((left, right) =>
      left.title.localeCompare(right.title, undefined, { sensitivity: "base" }),
    );

  const candidates: Array<ManagedProjectCandidate> = [
    ...eligibleProjects.map((project) => ({
      id: project.id,
      title: project.title,
      workspaceRoot: project.workspaceRoot,
      archived: project.archivedAt != null,
      project,
    })),
    ...initialIds
      .filter((id) => !projectById.has(id))
      .map((id) => ({
        id,
        title: id,
        workspaceRoot: null,
        archived: false,
        project: null,
      })),
  ];

  const normalizedQuery = query.trim().toLowerCase();
  const filteredCandidates =
    normalizedQuery.length === 0
      ? candidates
      : candidates.filter(
          (candidate) =>
            candidate.title.toLowerCase().includes(normalizedQuery) ||
            (candidate.workspaceRoot?.toLowerCase().includes(normalizedQuery) ?? false),
        );

  const atLimit = selectedIds.length >= THREAD_MANAGED_PROJECTS_MAX;
  const normalizedSelected = normalizeManagedProjectIds(selectedIds, thread.projectId);
  const hasChanges = !sameProjectIdOrder(normalizedSelected, initialIds);

  const toggleProject = (projectId: ProjectId, checked: boolean) => {
    setSubmitError(null);
    if (checked && (selectedSet.has(projectId) || atLimit)) return;
    setSelectedIds(
      checked ? [...selectedIds, projectId] : selectedIds.filter((id) => id !== projectId),
    );
  };

  const handleSave = async () => {
    if (submittingRef.current || !canOperate) return;
    if (!primaryIsScratch && initialIds.length > 0 && normalizedSelected.length === 0) {
      onOpenChange(false);
      openSuperProjectDissolveDialog({
        threadRef,
        removedProjectIds: initialIds,
        remainingProjectId: thread.projectId,
        removingPrimary: false,
        initialStep: "keep-or-delete",
      });
      return;
    }
    submittingRef.current = true;
    setSubmitError(null);
    setPending(true);
    const result = await setManagedProjects({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        managedProjectIds: normalizedSelected,
      },
    });
    submittingRef.current = false;
    setPending(false);
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      const description =
        thrownErrorMessage(error, m) ?? m(msg("Could not update managed projects."));
      setSubmitError(description);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Could not update managed projects")),
          description,
        }),
      );
      return;
    }
    if (primaryIsScratch || normalizedSelected.length > 0) {
      useUiStateStore.getState().unmarkSuperProjectKept(scopedThreadKey(threadRef));
    }
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={(next) => (pending ? undefined : onOpenChange(next))}>
      <DialogPopup className="max-w-xl" initialFocus={searchInputRef}>
        <DialogHeader>
          <DialogTitle>
            <T>Manage projects</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Attach additional projects in this environment so this thread can work across them.
            </T>
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3 px-6">
          <div className="flex items-center justify-between gap-2 text-xs">
            <div className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
              {primaryProjectTitle ? (
                <>
                  {primaryProject ? (
                    <ProjectFavicon project={primaryProject} className="size-3.5 shrink-0" />
                  ) : (
                    <FolderIcon aria-hidden className="size-3.5 shrink-0" />
                  )}
                  <span className="truncate">
                    <T>
                      Primary: <Var>{primaryProjectTitle}</Var>
                    </T>
                  </span>
                </>
              ) : null}
            </div>
            <Badge
              variant={atLimit ? "warning" : "secondary"}
              size="sm"
              data-testid="managed-projects-count"
            >
              <span className="tabular-nums">
                {selectedIds.length} / {THREAD_MANAGED_PROJECTS_MAX}
              </span>
            </Badge>
          </div>
          <Input
            ref={searchInputRef}
            type="search"
            placeholder={gt("Search projects…")}
            aria-label={gt("Search projects")}
            value={query}
            readOnly={pending}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
        <DialogPanel className="max-h-72">
          <div className="space-y-2">
            {filteredCandidates.length === 0 ? (
              <p className="py-6 text-center text-sm text-muted-foreground">
                {candidates.length === 0 ? (
                  <T>No other projects in this environment.</T>
                ) : (
                  <T>No matching projects.</T>
                )}
              </p>
            ) : (
              <div className="divide-y divide-border/60 rounded-lg border border-border/70">
                {filteredCandidates.map((candidate) => {
                  const isSelected = selectedSet.has(candidate.id);
                  const isDisabled = pending || !canOperate || (!isSelected && atLimit);
                  return (
                    <label
                      key={candidate.id}
                      className={cn(
                        "flex items-center gap-2.5 px-3 py-2 text-sm transition-colors",
                        isDisabled
                          ? "cursor-not-allowed opacity-60"
                          : "cursor-pointer hover:bg-accent/50",
                      )}
                    >
                      <Checkbox
                        checked={isSelected}
                        disabled={isDisabled}
                        onCheckedChange={(checked) => toggleProject(candidate.id, checked === true)}
                      />
                      {candidate.project ? (
                        <ProjectFavicon project={candidate.project} className="size-4 shrink-0" />
                      ) : (
                        <FolderIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                      )}
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-1.5">
                          <span className="truncate font-medium text-foreground">
                            {candidate.title}
                          </span>
                          {candidate.archived ? (
                            <Badge variant="secondary" size="sm">
                              <T context="project state">Archived</T>
                            </Badge>
                          ) : null}
                        </span>
                        {candidate.workspaceRoot ? (
                          <SharedTooltipTrigger
                            render={
                              <span className="block truncate text-xs text-muted-foreground" />
                            }
                            label={candidate.workspaceRoot}
                          >
                            {formatShortWorkspacePath(candidate.workspaceRoot)}
                          </SharedTooltipTrigger>
                        ) : null}
                      </span>
                    </label>
                  );
                })}
              </div>
            )}
            {atLimit ? (
              <p className="text-xs text-muted-foreground">
                <T>
                  Maximum of <Var>{THREAD_MANAGED_PROJECTS_MAX}</Var> additional projects selected.
                  Uncheck one to select another.
                </T>
              </p>
            ) : null}
            {submitError ? (
              <p role="alert" className="text-xs text-destructive">
                {submitError}
              </p>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <div className="sm:mr-auto">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                setSubmitError(null);
                setSelectedIds([]);
              }}
              disabled={pending || !canOperate || selectedIds.length === 0}
            >
              <T context="verb, clear selection">Clear</T>
            </Button>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => onOpenChange(false)}
            disabled={pending}
          >
            <T>Cancel</T>
          </Button>
          <Button
            type="button"
            size="sm"
            onClick={() => void handleSave()}
            disabled={pending || !canOperate || !hasChanges}
          >
            {pending ? gt("Saving…") : gt("Save", { $context: "verb, button" })}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
