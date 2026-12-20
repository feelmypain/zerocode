import { thrownErrorMessage } from "@zerocode/client-runtime/errors";
import { scopeProjectRef, scopedThreadKey } from "@zerocode/client-runtime/environment";
import { isScratchProject } from "@zerocode/client-runtime/state/projects";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@zerocode/client-runtime/state/runtime";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@zerocode/client-runtime/state/shell";
import { AuthOrchestrationOperateScope, type ProjectId } from "@zerocode/contracts";
import { useAtomValue } from "@effect/atom-react";
import { msg, T, useGT, Var } from "gt-react";
import { FolderIcon } from "lucide-react";
import { useRef, useState } from "react";

import { useComposerDraftStore } from "~/composerDraftStore";
import { useThreadActions } from "~/hooks/useThreadActions";
import { m } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import {
  useProjects,
  useQuietThreadShells,
  useServerConfigs,
  useThreadShell,
} from "~/state/entities";
import { projectEnvironment } from "~/state/projects";
import { useEnvironmentScope } from "~/state/session";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { useUiStateStore } from "~/uiStateStore";
import { ProjectFavicon } from "../ProjectFavicon";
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
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  closeSuperProjectDissolveDialog,
  formatShortWorkspacePath,
  superProjectDissolvePromptAtom,
  type SuperProjectDissolveRequest,
  type SuperProjectDissolveStep,
} from "./managedProjectsDialogState";

type DeleteDisposition = "keep-conversation" | "delete-conversation";

export function SuperProjectDissolveDialogHost() {
  const request = useAtomValue(superProjectDissolvePromptAtom);
  const thread = useThreadShell(request?.threadRef ?? null);
  if (request === null || thread === null || thread.lineage.relationshipToParent === "subagent") {
    return null;
  }
  return (
    <SuperProjectDissolveDialog
      key={`${scopedThreadKey(request.threadRef)}:${request.remainingProjectId}:${request.initialStep}`}
      open
      request={request}
      thread={thread}
      onClose={closeSuperProjectDissolveDialog}
    />
  );
}

function SuperProjectDissolveDialog(props: {
  readonly open: boolean;
  readonly request: SuperProjectDissolveRequest;
  readonly thread: EnvironmentThreadShell;
  readonly onClose: () => void;
}) {
  const { open, request, thread, onClose } = props;
  const gt = useGT();
  const { deleteThread, moveThreadToProject, setThreadManagedProjects } = useThreadActions();
  const deleteProject = useOrchestrationCommand(projectEnvironment.delete, {
    reportFailure: false,
  });
  const projects = useProjects();
  const threadShells = useQuietThreadShells();
  const serverConfigs = useServerConfigs();
  const canOperate = useEnvironmentScope(
    request.threadRef.environmentId,
    AuthOrchestrationOperateScope,
  );
  const [step, setStep] = useState<SuperProjectDissolveStep>(request.initialStep);
  const [disposition, setDisposition] = useState<DeleteDisposition>("keep-conversation");
  const [alsoRemoveProject, setAlsoRemoveProject] = useState(false);
  const [pending, setPending] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const submittingRef = useRef(false);

  const serverConfig = serverConfigs.get(request.threadRef.environmentId);
  const scratchWorkspaceRoot = serverConfig?.scratchWorkspaceRoot;
  const environmentProjects = projects.filter(
    (project) => project.environmentId === request.threadRef.environmentId,
  );
  const projectById = new Map(environmentProjects.map((project) => [project.id, project] as const));

  const formatProjectTitle = (project: EnvironmentProject | null, fallbackId: ProjectId) =>
    project
      ? project.isScratch || isScratchProject(project, scratchWorkspaceRoot)
        ? gt("No project")
        : project.title
      : fallbackId;

  const remainingProject = projectById.get(request.remainingProjectId) ?? null;
  const coordinator = projectById.get(thread.projectId);
  if (
    (coordinator && isScratchProject(coordinator, scratchWorkspaceRoot)) ||
    (remainingProject && isScratchProject(remainingProject, scratchWorkspaceRoot))
  ) {
    return null;
  }
  const remainingProjectTitle = formatProjectTitle(remainingProject, request.remainingProjectId);
  const removedProjectTitles = request.removedProjectIds.map((projectId) =>
    formatProjectTitle(projectById.get(projectId) ?? null, projectId),
  );
  const threadTitle = thread.title.trim() || gt("Untitled thread");

  const otherThreadsInRemainingProject = threadShells.filter(
    (shell) =>
      shell.deletedAt == null &&
      shell.environmentId === request.threadRef.environmentId &&
      shell.projectId === request.remainingProjectId &&
      shell.id !== thread.id,
  ).length;

  const canDeleteRemainingProject = canOperate && remainingProject !== null;
  const willAlsoRemoveProject = alsoRemoveProject && canDeleteRemainingProject;

  const failSubmit = (
    result: AtomCommandResult<unknown, unknown>,
    toastTitle: string,
    fallbackDescription: string,
  ) => {
    submittingRef.current = false;
    setPending(false);
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    const description = thrownErrorMessage(error, m) ?? fallbackDescription;
    setSubmitError(description);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: toastTitle,
        description,
      }),
    );
  };

  const applySingleProjectLayout = async (
    toastTitle: string,
    fallbackDescription: string,
  ): Promise<boolean> => {
    if (request.removingPrimary && thread.projectId !== request.remainingProjectId) {
      const moveResult = await moveThreadToProject(request.threadRef, request.remainingProjectId);
      if (moveResult._tag === "Failure") {
        failSubmit(moveResult, toastTitle, fallbackDescription);
        return false;
      }
    }
    if (thread.managedProjectIds.length > 0) {
      const managedResult = await setThreadManagedProjects(request.threadRef, []);
      if (managedResult._tag === "Failure") {
        failSubmit(managedResult, toastTitle, fallbackDescription);
        return false;
      }
    }
    return true;
  };

  const handleKeepSuperProject = async () => {
    if (submittingRef.current || !canOperate) return;
    submittingRef.current = true;
    setSubmitError(null);
    setPending(true);

    const updated = await applySingleProjectLayout(
      m(msg("Could not update Super Project")),
      m(msg("Could not update Super Project.")),
    );
    if (!updated) return;

    useUiStateStore.getState().markSuperProjectKept(scopedThreadKey(request.threadRef));
    request.onRemoved?.();
    submittingRef.current = false;
    setPending(false);
    toastManager.add({
      type: "success",
      title: m(msg("Kept Super Project with {project}", { project: remainingProjectTitle })),
    });
    onClose();
  };

  const handleConfirmDelete = async () => {
    if (submittingRef.current || !canOperate) return;
    submittingRef.current = true;
    setSubmitError(null);
    setPending(true);

    if (disposition === "keep-conversation") {
      const updated = await applySingleProjectLayout(
        m(msg("Could not remove Super Project")),
        m(msg("Could not remove Super Project.")),
      );
      if (!updated) return;

      useUiStateStore.getState().unmarkSuperProjectKept(scopedThreadKey(request.threadRef));
      request.onRemoved?.();
      submittingRef.current = false;
      setPending(false);
      toastManager.add({
        type: "success",
        title: m(msg("Super Project removed")),
      });
      onClose();
      return;
    }

    useUiStateStore.getState().unmarkSuperProjectKept(scopedThreadKey(request.threadRef));
    const deleteThreadResult = await deleteThread(request.threadRef);
    if (deleteThreadResult._tag === "Failure") {
      failSubmit(
        deleteThreadResult,
        m(msg("Could not delete Super Project")),
        m(msg("Could not delete Super Project.")),
      );
      return;
    }

    if (willAlsoRemoveProject) {
      const deleteProjectResult = await deleteProject({
        environmentId: request.threadRef.environmentId,
        input: {
          projectId: request.remainingProjectId,
          force: true,
        },
      });
      if (deleteProjectResult._tag === "Failure") {
        submittingRef.current = false;
        setPending(false);
        request.onRemoved?.();
        if (!isAtomCommandInterrupted(deleteProjectResult)) {
          const error = squashAtomCommandFailure(deleteProjectResult);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: m(msg("Conversation deleted, but could not remove project")),
              description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
            }),
          );
        }
        onClose();
        return;
      }
      const projectRef = scopeProjectRef(
        request.threadRef.environmentId,
        request.remainingProjectId,
      );
      const draftStore = useComposerDraftStore.getState();
      const draft = draftStore.getDraftThreadByProjectRef(projectRef);
      if (draft) {
        draftStore.clearDraftThread(draft.draftId);
      }
      draftStore.clearProjectDraftThreadId(projectRef);
    }

    request.onRemoved?.();
    submittingRef.current = false;
    setPending(false);
    onClose();
    toastManager.add({
      type: "success",
      title: willAlsoRemoveProject
        ? m(msg("Deleted Super Project and removed {project}", { project: remainingProjectTitle }))
        : m(msg("Deleted Super Project")),
    });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !pending) onClose();
      }}
    >
      <DialogPopup className="max-w-lg">
        {step === "keep-or-delete" ? (
          <>
            <DialogHeader>
              <DialogTitle>
                <T>Only 1 project remains</T>
              </DialogTitle>
              <DialogDescription>
                {removedProjectTitles.length === 1 ? (
                  <T>
                    Removing <Var>{removedProjectTitles[0]}</Var> leaves only{" "}
                    <Var>{remainingProjectTitle}</Var> in this Super Project. Would you like to keep
                    it as a Super Project or delete the Super Project?
                  </T>
                ) : (
                  <T>
                    Removing those projects leaves only <Var>{remainingProjectTitle}</Var> in this
                    Super Project. Would you like to keep it as a Super Project or delete the Super
                    Project?
                  </T>
                )}
              </DialogDescription>
            </DialogHeader>
            <DialogPanel>
              <div className="space-y-3">
                <div className="flex items-start gap-2.5 rounded-lg border bg-muted/30 px-3 py-2.5">
                  <div className="mt-0.5 shrink-0">
                    {remainingProject ? (
                      <ProjectFavicon project={remainingProject} className="size-4 shrink-0" />
                    ) : (
                      <FolderIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                    )}
                  </div>
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="truncate text-sm font-medium text-foreground">
                      {remainingProjectTitle}
                    </div>
                    {remainingProject?.workspaceRoot ? (
                      <SharedTooltipTrigger
                        render={<div className="truncate text-xs text-muted-foreground" />}
                        label={remainingProject.workspaceRoot}
                      >
                        {formatShortWorkspacePath(remainingProject.workspaceRoot)}
                      </SharedTooltipTrigger>
                    ) : null}
                    <div className="truncate text-xs text-muted-foreground">
                      <T>
                        Conversation: <Var>{threadTitle}</Var>
                      </T>
                    </div>
                  </div>
                </div>
                {submitError !== null ? (
                  <p role="alert" className="text-xs text-destructive">
                    {submitError}
                  </p>
                ) : null}
              </div>
            </DialogPanel>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={onClose}
                disabled={pending}
              >
                <T>Cancel</T>
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                data-testid="super-project-keep-button"
                onClick={() => void handleKeepSuperProject()}
                disabled={pending || !canOperate}
              >
                <T>Keep Super Project</T>
              </Button>
              <Button
                type="button"
                variant="destructive"
                size="sm"
                data-testid="super-project-delete-step-button"
                onClick={() => {
                  setSubmitError(null);
                  setStep("delete-disposition");
                }}
                disabled={pending || !canOperate}
              >
                <T>Delete Super Project</T>
              </Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>
                <T>Delete Super Project</T>
              </DialogTitle>
              <DialogDescription>
                <T>Choose what to do with the remaining conversation and project.</T>
              </DialogDescription>
            </DialogHeader>
            <DialogPanel>
              <div className="space-y-3">
                <div
                  role="radiogroup"
                  aria-label={gt("Delete Super Project options")}
                  className="space-y-2"
                >
                  <button
                    type="button"
                    role="radio"
                    aria-checked={disposition === "keep-conversation"}
                    data-testid="super-project-keep-conversation-option"
                    disabled={pending}
                    onClick={() => {
                      setSubmitError(null);
                      setDisposition("keep-conversation");
                    }}
                    className={cn(
                      "flex w-full cursor-pointer items-start gap-3 rounded-lg border px-3 py-2.5 text-left transition-colors outline-none",
                      "focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      "disabled:cursor-not-allowed disabled:opacity-60",
                      disposition === "keep-conversation"
                        ? "border-primary bg-primary/5 ring-1 ring-inset ring-primary/30"
                        : "border-border/70 hover:bg-accent/50",
                    )}
                  >
                    <span
                      aria-hidden
                      className={cn(
                        "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border transition-colors",
                        disposition === "keep-conversation"
                          ? "border-primary"
                          : "border-muted-foreground/40",
                      )}
                    >
                      {disposition === "keep-conversation" ? (
                        <span className="size-2 rounded-full bg-primary" />
                      ) : null}
                    </span>
                    <span className="min-w-0 flex-1 space-y-0.5">
                      <span className="block text-sm font-medium text-foreground">
                        <T>Keep conversation and project</T>
                      </span>
                      <span className="block text-xs text-muted-foreground">
                        <T>
                          Dissolve the Super Project and keep &quot;<Var>{threadTitle}</Var>&quot;
                          as a regular conversation in <Var>{remainingProjectTitle}</Var>.
                        </T>
                      </span>
                    </span>
                  </button>

                  <button
                    type="button"
                    role="radio"
                    aria-checked={disposition === "delete-conversation"}
                    data-testid="super-project-delete-conversation-option"
                    disabled={pending}
                    onClick={() => {
                      setSubmitError(null);
                      setDisposition("delete-conversation");
                    }}
                    className={cn(
                      "flex w-full cursor-pointer items-start gap-3 rounded-lg border px-3 py-2.5 text-left transition-colors outline-none",
                      "focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      "disabled:cursor-not-allowed disabled:opacity-60",
                      disposition === "delete-conversation"
                        ? "border-destructive/60 bg-destructive/5 ring-1 ring-inset ring-destructive/25"
                        : "border-border/70 hover:bg-accent/50",
                    )}
                  >
                    <span
                      aria-hidden
                      className={cn(
                        "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border transition-colors",
                        disposition === "delete-conversation"
                          ? "border-destructive"
                          : "border-muted-foreground/40",
                      )}
                    >
                      {disposition === "delete-conversation" ? (
                        <span className="size-2 rounded-full bg-destructive" />
                      ) : null}
                    </span>
                    <span className="min-w-0 flex-1 space-y-0.5">
                      <span className="block text-sm font-medium text-foreground">
                        <T>Delete conversation with Super Project</T>
                      </span>
                      <span className="block text-xs text-muted-foreground">
                        <T>
                          Permanently delete &quot;<Var>{threadTitle}</Var>&quot; and its
                          conversation history.
                        </T>
                      </span>
                    </span>
                  </button>
                </div>

                {disposition === "delete-conversation" && canDeleteRemainingProject ? (
                  <div className="ml-6 rounded-lg border border-border/70 bg-muted/30 px-3 py-2.5">
                    <label
                      className={cn(
                        "flex items-start gap-2.5 text-sm",
                        pending || !canOperate ? "cursor-not-allowed opacity-60" : "cursor-pointer",
                      )}
                    >
                      <span className="mt-0.5 shrink-0">
                        <Checkbox
                          checked={alsoRemoveProject}
                          disabled={pending || !canOperate}
                          data-testid="super-project-also-remove-project-checkbox"
                          onCheckedChange={(checked) => {
                            setSubmitError(null);
                            setAlsoRemoveProject(checked === true);
                          }}
                        />
                      </span>
                      <span className="min-w-0 flex-1 space-y-1">
                        <span className="block font-medium text-foreground">
                          <T>
                            Also remove &quot;<Var>{remainingProjectTitle}</Var>&quot; from ZeroCode
                          </T>
                        </span>
                        <span className="block text-xs text-muted-foreground">
                          <T>
                            Unregisters the project from ZeroCode without deleting files on disk.
                          </T>
                        </span>
                        {otherThreadsInRemainingProject > 0 ? (
                          <span className="block text-xs font-medium text-warning-foreground">
                            {gt(
                              "{count, plural, one {Also removes {count} other conversation in this project.} other {Also removes {count} other conversations in this project.}}",
                              { count: otherThreadsInRemainingProject },
                            )}
                          </span>
                        ) : null}
                      </span>
                    </label>
                  </div>
                ) : null}

                {submitError !== null ? (
                  <p role="alert" className="text-xs text-destructive">
                    {submitError}
                  </p>
                ) : null}
              </div>
            </DialogPanel>
            <DialogFooter>
              {request.initialStep === "keep-or-delete" ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setSubmitError(null);
                    setStep("keep-or-delete");
                  }}
                  disabled={pending}
                >
                  <T>Back</T>
                </Button>
              ) : (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={onClose}
                  disabled={pending}
                >
                  <T>Cancel</T>
                </Button>
              )}
              <Button
                type="button"
                variant={disposition === "delete-conversation" ? "destructive" : "default"}
                size="sm"
                data-testid="super-project-confirm-delete-button"
                onClick={() => void handleConfirmDelete()}
                disabled={pending || !canOperate}
              >
                {disposition === "keep-conversation" ? (
                  <T>Keep conversation</T>
                ) : willAlsoRemoveProject ? (
                  <T>Delete conversation &amp; remove project</T>
                ) : (
                  <T>Delete Super Project</T>
                )}
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogPopup>
    </Dialog>
  );
}
