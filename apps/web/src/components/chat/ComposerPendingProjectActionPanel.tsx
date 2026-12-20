import {
  buildCreateProjectActionAnswer,
  buildOrganizeSuperProjectAnswer,
  canConfirmCreateProjectAction,
  canConfirmOrganizeSuperProject,
  initialCreateProjectActionForm,
  initialOrganizeSuperProjectForm,
  makeOrganizeSuperProjectPrimary,
  projectActionRequestFailureMessage,
  switchOrganizeSuperProjectMode,
  toggleOrganizeSuperProject,
  visibleOrganizeSuperProjectForm,
  type ProjectActionRequestItem,
} from "@zerocode/client-runtime/project-action-request";
import { isScratchProject } from "@zerocode/client-runtime/state/projects";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@zerocode/client-runtime/state/runtime";
import {
  THREAD_MANAGED_PROJECTS_MAX,
  type EnvironmentId,
  type ProjectActionRequestAnswerInput,
  type ProjectId,
} from "@zerocode/contracts";
import { newProjectFolderName } from "@zerocode/shared/path";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  AlertTriangleIcon,
  FolderIcon,
  FolderOpenIcon,
  FolderPlusIcon,
  LayersIcon,
  Trash2Icon,
  type LucideIcon,
} from "lucide-react";
import { memo, use, useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";

import { isInSideChatPane } from "~/lib/sideChatPane";
import { cn } from "~/lib/utils";
import { useProjects, useServerConfigs } from "~/state/entities";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { ProjectFavicon } from "../ProjectFavicon";
import { Button } from "../ui/button";
import { CheckboxMark } from "../ui/checkbox";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Input } from "../ui/input";
import { Kbd } from "../ui/kbd";
import { BackgroundThreadContext } from "./backgroundThread";
import { ComposerBanner } from "./ComposerBanner";
import { formatShortWorkspacePath } from "./managedProjectsDialogState";

interface ComposerPendingProjectActionPanelProps {
  readonly environmentId: EnvironmentId;
  readonly requests: ReadonlyArray<ProjectActionRequestItem>;
  readonly disabled?: boolean;
  readonly isSubagentThread?: boolean;
  readonly threadPrimaryProjectId?: ProjectId | null;
}

interface ActionCardProps {
  readonly environmentId: EnvironmentId;
  readonly item: ProjectActionRequestItem;
  readonly totalCount: number;
  readonly disabled: boolean;
  readonly isSubagentThread: boolean;
  readonly threadPrimaryProjectId: ProjectId | null;
}

export const ComposerPendingProjectActionPanel = memo(function ComposerPendingProjectActionPanel(
  props: ComposerPendingProjectActionPanelProps,
) {
  const activeRequest = props.requests[0];
  if (!activeRequest) return null;

  const cardProps: ActionCardProps = {
    environmentId: props.environmentId,
    item: activeRequest,
    totalCount: props.requests.length,
    disabled: props.disabled === true,
    isSubagentThread: props.isSubagentThread === true,
    threadPrimaryProjectId: props.threadPrimaryProjectId ?? null,
  };

  switch (activeRequest.actionKind) {
    case "create_project":
      return <CreateProjectActionCard key={activeRequest.id} {...cardProps} />;
    case "delete_project":
      return <DeleteProjectActionCard key={activeRequest.id} {...cardProps} />;
    case "organize_super_project":
      return <OrganizeSuperProjectCard key={activeRequest.id} {...cardProps} />;
  }
});

function OptionRadio({ checked }: { readonly checked: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "relative inline-flex size-4 shrink-0 items-center justify-center rounded-full border border-foreground/55 bg-background not-dark:bg-clip-padding dark:bg-input/32",
        checked ? "shadow-none" : "shadow-xs/5",
      )}
    >
      {checked ? (
        <span className="-inset-px absolute flex items-center justify-center rounded-full bg-primary before:size-1.5 before:rounded-full before:bg-primary-foreground" />
      ) : null}
    </span>
  );
}

function useProjectActionSubmission(
  environmentId: EnvironmentId,
  item: ProjectActionRequestItem,
  disabled: boolean,
) {
  const messages = useMessages();
  const answerCommand = useAtomCommand(serverEnvironment.answerProjectActionRequest, {
    label: "answer project action request",
    reportFailure: false,
    reportDefect: false,
  });
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlightRef = useRef(false);

  const sendAnswer = async (answer: ProjectActionRequestAnswerInput["answer"]) => {
    if (disabled || inFlightRef.current) return;
    inFlightRef.current = true;
    setSubmitting(true);
    setError(null);
    const result = await answerCommand({
      environmentId,
      input: {
        threadId: item.threadId,
        turnItemId: item.id,
        answer,
      },
    });
    inFlightRef.current = false;
    setSubmitting(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setError(projectActionRequestFailureMessage(squashAtomCommandFailure(result), messages));
    }
  };

  return {
    submitting,
    responseDisabled: disabled || submitting,
    error,
    clearError: () => setError(null),
    sendAnswer,
    decline: () => {
      void sendAnswer({ type: "decline" });
    },
  };
}

function ProjectActionBannerShell(props: {
  readonly item: ProjectActionRequestItem;
  readonly totalCount: number;
  readonly headerIcon: LucideIcon;
  readonly headerTitle: string;
  readonly headerSubtitle?: string | undefined;
  readonly confirmLabel: string;
  readonly confirmVariant?: "default" | "destructive";
  readonly canConfirm: boolean;
  readonly responseDisabled: boolean;
  readonly error: string | null;
  readonly onDecline: () => void;
  readonly onConfirm: () => void;
  readonly children: ReactNode;
}) {
  const {
    item,
    totalCount,
    headerIcon: HeaderIcon,
    headerTitle,
    headerSubtitle,
    confirmLabel,
    confirmVariant = "default",
    canConfirm,
    responseDisabled,
    error,
    onDecline,
    onConfirm,
    children,
  } = props;
  const gt = useGT();
  const backgroundThread = use(BackgroundThreadContext);
  const [collapsed, setCollapsed] = useState(false);

  const handleEscape = useEffectEvent(() => {
    if (responseDisabled || collapsed) return;
    onDecline();
  });

  // oxlint-disable-next-line zerocode/no-unreasoned-state-sync -- subscribes a document Escape key listener while a project confirmation popup is open
  useEffect(() => {
    if (responseDisabled || collapsed || backgroundThread) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (isInSideChatPane(event.target)) return;
      if (
        event.target instanceof HTMLElement &&
        event.target.closest('[role="dialog"], [aria-modal="true"], [role="menu"]')
      ) {
        return;
      }
      event.preventDefault();
      handleEscape();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [backgroundThread, collapsed, responseDisabled]);

  return (
    <div data-project-action-panel="true" data-project-action-kind={item.actionKind}>
      <Collapsible open={!collapsed} onOpenChange={(open) => setCollapsed(!open)}>
        <CollapsibleTrigger
          render={<ComposerBanner.Row render={<button type="button" />} />}
          title={collapsed ? gt("Show project confirmation") : gt("Hide project confirmation")}
          className="px-4 py-1.5"
        >
          <ComposerBanner.Icon
            className={item.actionKind === "delete_project" ? "text-warning" : undefined}
          >
            <HeaderIcon className="size-3.5" />
          </ComposerBanner.Icon>
          <ComposerBanner.Content>
            <span className="min-w-0 truncate font-medium text-foreground">{headerTitle}</span>
            {headerSubtitle ? (
              <>
                <ComposerBanner.Separator />
                <span className="min-w-0 truncate text-muted-foreground">{headerSubtitle}</span>
              </>
            ) : null}
          </ComposerBanner.Content>
          <ComposerBanner.Actions className="gap-0">
            {totalCount > 1 ? <ComposerBanner.Count>1/{totalCount}</ComposerBanner.Count> : null}
            <ComposerBanner.ToggleIcon expanded={!collapsed} />
            <ComposerBanner.Dismiss
              render={<span role="button" tabIndex={0} />}
              aria-label={gt("Cancel project action")}
              title={gt("Cancel project action")}
              disabled={responseDisabled}
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                onDecline();
              }}
              onKeyDown={(event) => {
                if (event.key !== "Enter" && event.key !== " ") return;
                event.preventDefault();
                event.stopPropagation();
                onDecline();
              }}
            />
          </ComposerBanner.Actions>
        </CollapsibleTrigger>

        <CollapsiblePanel>
          <ComposerBanner.Scroll className="max-h-[min(19rem,calc(var(--app-viewport-height)*0.34))]">
            <ComposerBanner.Body className="ps-4 pe-4 pb-2 pt-0.5 sm:ps-4">
              {item.reason ? (
                <p className="mb-2 text-xs text-muted-foreground">{item.reason}</p>
              ) : null}
              {children}
            </ComposerBanner.Body>
          </ComposerBanner.Scroll>

          <div className="px-4 pb-2">
            {error !== null ? (
              <p role="alert" className="mb-2 text-xs text-destructive">
                {error}
              </p>
            ) : null}

            <div className="flex items-center justify-between gap-2 border-t border-border/50 pt-2">
              <span className="inline-flex items-center gap-1 text-2xs text-muted-foreground">
                <Kbd>Esc</Kbd>
                <T>to cancel</T>
              </span>
              <div className="flex items-center gap-1.5">
                <Button size="xs" variant="ghost" disabled={responseDisabled} onClick={onDecline}>
                  <T>Cancel</T>
                </Button>
                <Button
                  size="xs"
                  variant={confirmVariant}
                  disabled={responseDisabled || !canConfirm}
                  onClick={onConfirm}
                >
                  {confirmLabel}
                </Button>
              </div>
            </div>
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </div>
  );
}

const CreateProjectActionCard = memo(function CreateProjectActionCard(props: ActionCardProps) {
  const { environmentId, item, totalCount, disabled, isSubagentThread } = props;
  const gt = useGT();
  const submission = useProjectActionSubmission(environmentId, item, disabled);
  const [form, setForm] = useState(() => initialCreateProjectActionForm(item, isSubagentThread));

  const canPickFolder = typeof window !== "undefined" && window.desktopBridge !== undefined;
  const canConfirm = canConfirmCreateProjectAction(form);
  const managedFolderSlug = newProjectFolderName(form.title.trim() || "project");
  const managedRootPreview = item.managedProjectsRoot
    ? `${formatShortWorkspacePath(item.managedProjectsRoot)}/${managedFolderSlug}`
    : `projects/${managedFolderSlug}`;

  const handleConfirm = () => {
    if (!canConfirm || submission.responseDisabled) return;
    void submission.sendAnswer(buildCreateProjectActionAnswer(form, isSubagentThread));
  };

  const handlePickFolder = async () => {
    if (submission.responseDisabled || !window.desktopBridge) return;
    const trimmed = form.workspaceRoot.trim();
    const picked = await window.desktopBridge.pickFolder(
      trimmed.length > 0 ? { initialPath: trimmed } : {},
    );
    if (picked) {
      setForm((prev) => ({ ...prev, workspaceMode: "custom", workspaceRoot: picked }));
      submission.clearError();
    }
  };

  return (
    <ProjectActionBannerShell
      item={item}
      totalCount={totalCount}
      headerIcon={FolderPlusIcon}
      headerTitle={form.attachToThread ? gt("Create subproject") : gt("Create project")}
      headerSubtitle={form.title.trim() || item.proposedTitle}
      confirmLabel={
        submission.submitting
          ? gt("Creating…")
          : form.attachToThread
            ? gt("Create & add")
            : gt("Create project")
      }
      canConfirm={canConfirm}
      responseDisabled={submission.responseDisabled}
      error={submission.error}
      onDecline={submission.decline}
      onConfirm={handleConfirm}
    >
      <div className="space-y-2.5">
        <div className="space-y-1">
          <label
            htmlFor={`project-action-title-${item.id}`}
            className="block text-2xs font-medium text-muted-foreground"
          >
            <T>Project name</T>
          </label>
          <Input
            id={`project-action-title-${item.id}`}
            size="compact"
            disabled={submission.responseDisabled}
            value={form.title}
            placeholder={gt("e.g. mobile-api")}
            onChange={(event) => {
              setForm((prev) => ({ ...prev, title: event.target.value }));
              submission.clearError();
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" && canConfirm) {
                event.preventDefault();
                handleConfirm();
              }
            }}
          />
        </div>

        <div className="space-y-1">
          <span className="block text-2xs font-medium text-muted-foreground">
            <T>Workspace folder</T>
          </span>
          <div className="space-y-0.5">
            <button
              type="button"
              aria-pressed={form.workspaceMode === "managed"}
              disabled={submission.responseDisabled}
              onClick={() => {
                setForm((prev) => ({ ...prev, workspaceMode: "managed" }));
                submission.clearError();
              }}
              className={cn(
                "flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left transition-colors focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
                form.workspaceMode === "managed"
                  ? "bg-muted/45 text-foreground"
                  : "text-foreground/75 hover:bg-muted/30",
                submission.responseDisabled ? "cursor-not-allowed opacity-50" : "cursor-pointer",
              )}
            >
              <span className="mt-0.5 flex shrink-0 items-center">
                <OptionRadio checked={form.workspaceMode === "managed"} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-xs font-medium">
                  <T>Let ZeroCode create it</T>
                </span>
                <span className="block truncate font-mono text-2xs text-muted-foreground">
                  {managedRootPreview}
                </span>
              </span>
            </button>

            <button
              type="button"
              aria-pressed={form.workspaceMode === "custom"}
              disabled={submission.responseDisabled}
              onClick={() => {
                setForm((prev) => ({ ...prev, workspaceMode: "custom" }));
                submission.clearError();
              }}
              className={cn(
                "flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left transition-colors focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
                form.workspaceMode === "custom"
                  ? "bg-muted/45 text-foreground"
                  : "text-foreground/75 hover:bg-muted/30",
                submission.responseDisabled ? "cursor-not-allowed opacity-50" : "cursor-pointer",
              )}
            >
              <span className="mt-0.5 flex shrink-0 items-center">
                <OptionRadio checked={form.workspaceMode === "custom"} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-xs font-medium">
                  <T>Use a predefined folder</T>
                </span>
                <span className="block text-2xs text-muted-foreground">
                  <T>Register an existing directory or create one at a custom path</T>
                </span>
              </span>
            </button>
          </div>

          {form.workspaceMode === "custom" ? (
            <div className="space-y-1.5 ps-6 pt-1">
              <div className="flex items-center gap-1.5">
                <div className="min-w-0 flex-1">
                  <Input
                    aria-label={gt("Workspace path")}
                    size="compact"
                    font="mono"
                    disabled={submission.responseDisabled}
                    value={form.workspaceRoot}
                    placeholder={gt("/path/to/project")}
                    onChange={(event) => {
                      setForm((prev) => ({ ...prev, workspaceRoot: event.target.value }));
                      submission.clearError();
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && canConfirm) {
                        event.preventDefault();
                        handleConfirm();
                      }
                    }}
                  />
                </div>
                {canPickFolder ? (
                  <Button
                    size="compact"
                    variant="outline"
                    disabled={submission.responseDisabled}
                    onClick={() => void handlePickFolder()}
                  >
                    <FolderOpenIcon className="size-3.5" aria-hidden />
                    <T>Browse</T>
                  </Button>
                ) : null}
              </div>

              <button
                type="button"
                role="checkbox"
                aria-checked={form.createIfMissing}
                disabled={submission.responseDisabled}
                onClick={() =>
                  setForm((prev) => ({ ...prev, createIfMissing: !prev.createIfMissing }))
                }
                className={cn(
                  "flex items-center gap-2 rounded-md py-0.5 text-left text-xs text-foreground/80 hover:text-foreground",
                  submission.responseDisabled ? "cursor-not-allowed opacity-50" : "cursor-pointer",
                )}
              >
                <CheckboxMark checked={form.createIfMissing} variant="contrast" />
                <span>
                  <T>Create folder if it does not exist</T>
                </span>
              </button>
            </div>
          ) : null}
        </div>

        {!isSubagentThread ? (
          <button
            type="button"
            role="checkbox"
            aria-checked={form.attachToThread}
            disabled={submission.responseDisabled}
            onClick={() => setForm((prev) => ({ ...prev, attachToThread: !prev.attachToThread }))}
            className={cn(
              "flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-muted/30",
              submission.responseDisabled ? "cursor-not-allowed opacity-50" : "cursor-pointer",
            )}
          >
            <span className="mt-0.5 flex shrink-0 items-center">
              <CheckboxMark checked={form.attachToThread} variant="contrast" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-xs font-medium text-foreground">
                <T>Add under this Super Project</T>
              </span>
              <span className="block text-2xs text-muted-foreground">
                <T>Lists this project under the thread and gives the agent access to it</T>
              </span>
            </span>
          </button>
        ) : null}
      </div>
    </ProjectActionBannerShell>
  );
});

const DeleteProjectActionCard = memo(function DeleteProjectActionCard(props: ActionCardProps) {
  const { environmentId, item, totalCount, disabled } = props;
  const gt = useGT();
  const projects = useProjects();
  const submission = useProjectActionSubmission(environmentId, item, disabled);
  const [deleteFilesOnDisk, setDeleteFilesOnDisk] = useState(false);

  const targetProject =
    item.targetProjectId === undefined
      ? null
      : (projects.find(
          (candidate) =>
            candidate.environmentId === environmentId && candidate.id === item.targetProjectId,
        ) ?? null);
  const canConfirm = item.targetProjectId !== undefined;

  return (
    <ProjectActionBannerShell
      item={item}
      totalCount={totalCount}
      headerIcon={Trash2Icon}
      headerTitle={gt("Delete project")}
      headerSubtitle={item.targetProjectTitle}
      confirmLabel={submission.submitting ? gt("Deleting…") : gt("Delete project")}
      confirmVariant="destructive"
      canConfirm={canConfirm}
      responseDisabled={submission.responseDisabled}
      error={submission.error}
      onDecline={submission.decline}
      onConfirm={() => {
        if (!canConfirm || submission.responseDisabled) return;
        void submission.sendAnswer({ type: "approve_delete", deleteFilesOnDisk });
      }}
    >
      <div className="space-y-2.5">
        <div className="flex items-center gap-2.5 rounded-lg border border-border/70 bg-background/60 px-2.5 py-2">
          {targetProject ? (
            <ProjectFavicon project={targetProject} className="size-4 shrink-0" />
          ) : (
            <FolderIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          )}
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="truncate text-xs font-medium text-foreground">
                {item.targetProjectTitle ?? item.targetProjectId}
              </span>
              {item.targetIsManagedInThread ? (
                <span className="rounded bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground">
                  <T>In this Super Project</T>
                </span>
              ) : null}
              {(item.targetThreadCount ?? 0) > 0 ? (
                <span className="rounded bg-warning/15 px-1.5 py-0.5 text-2xs text-warning-foreground">
                  {gt("{count, plural, one {{count} thread} other {{count} threads}}", {
                    count: item.targetThreadCount ?? 0,
                  })}
                </span>
              ) : null}
            </div>
            {item.targetWorkspaceRoot ? (
              <span className="block truncate font-mono text-2xs text-muted-foreground">
                {item.targetWorkspaceRoot}
              </span>
            ) : null}
          </div>
        </div>

        <p className="text-xs text-muted-foreground">
          <T>
            Unregisters this project from ZeroCode and detaches it from Super Projects. Files on
            disk stay untouched unless you opt in below.
          </T>
        </p>

        <button
          type="button"
          role="checkbox"
          aria-checked={deleteFilesOnDisk}
          disabled={submission.responseDisabled}
          onClick={() => {
            setDeleteFilesOnDisk((prev) => !prev);
            submission.clearError();
          }}
          className={cn(
            "flex w-full items-start gap-2 rounded-md border px-2 py-1.5 text-left transition-colors",
            deleteFilesOnDisk
              ? "border-destructive/35 bg-destructive/8 text-foreground"
              : "border-transparent hover:bg-muted/30 text-foreground/85",
            submission.responseDisabled ? "cursor-not-allowed opacity-50" : "cursor-pointer",
          )}
        >
          <span className="mt-0.5 flex shrink-0 items-center">
            <CheckboxMark checked={deleteFilesOnDisk} variant="contrast" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-1 text-xs font-medium">
              {deleteFilesOnDisk ? (
                <AlertTriangleIcon className="size-3 text-destructive" aria-hidden />
              ) : null}
              <T>Also permanently delete folder on disk</T>
            </span>
            {deleteFilesOnDisk && item.targetWorkspaceRoot ? (
              <span className="block truncate font-mono text-2xs text-destructive">
                {item.targetWorkspaceRoot}
              </span>
            ) : null}
          </span>
        </button>
      </div>
    </ProjectActionBannerShell>
  );
});

const OrganizeSuperProjectCard = memo(function OrganizeSuperProjectCard(props: ActionCardProps) {
  const { environmentId, item, totalCount, disabled, isSubagentThread, threadPrimaryProjectId } =
    props;
  const gt = useGT();
  const projects = useProjects();
  const serverConfig = useServerConfigs().get(environmentId);
  const submission = useProjectActionSubmission(environmentId, item, disabled);
  const [draft, setForm] = useState(() => initialOrganizeSuperProjectForm(item, isSubagentThread));
  const scratchProjectId = projects.find(
    (candidate) =>
      candidate.environmentId === environmentId &&
      isScratchProject(candidate, serverConfig?.scratchWorkspaceRoot),
  )?.id;
  const form = visibleOrganizeSuperProjectForm(draft, scratchProjectId);
  const leadingProjectId = form.primaryProjectId ?? form.managedProjectIds[0];

  const envProjects = projects.filter(
    (candidate) =>
      candidate.environmentId === environmentId &&
      candidate.archivedAt == null &&
      !isScratchProject(candidate, serverConfig?.scratchWorkspaceRoot),
  );
  const canConfirm = canConfirmOrganizeSuperProject(form);

  return (
    <ProjectActionBannerShell
      item={item}
      totalCount={totalCount}
      headerIcon={LayersIcon}
      headerTitle={
        form.mode === "new_thread" ? gt("Create Super Project") : gt("Update Super Project")
      }
      headerSubtitle={form.title.trim() || item.proposedTitle}
      confirmLabel={
        submission.submitting
          ? gt("Applying…")
          : form.mode === "new_thread"
            ? gt("Create Super Project")
            : gt("Update Super Project")
      }
      canConfirm={canConfirm}
      responseDisabled={submission.responseDisabled}
      error={submission.error}
      onDecline={submission.decline}
      onConfirm={() => {
        if (!canConfirm || submission.responseDisabled) return;
        void submission.sendAnswer(buildOrganizeSuperProjectAnswer(form));
      }}
    >
      <div className="space-y-2.5">
        <div className="flex flex-wrap items-center gap-1.5">
          {!isSubagentThread ? (
            <Button
              size="xs"
              variant={form.mode === "current_thread" ? "secondary" : "ghost"}
              disabled={submission.responseDisabled}
              onClick={() => {
                setForm(
                  switchOrganizeSuperProjectMode(
                    form,
                    "current_thread",
                    threadPrimaryProjectId,
                    item.proposedPrimaryProjectId,
                  ),
                );
                submission.clearError();
              }}
            >
              <T>Update this thread</T>
            </Button>
          ) : null}
          <Button
            size="xs"
            variant={form.mode === "new_thread" ? "secondary" : "ghost"}
            disabled={submission.responseDisabled}
            onClick={() => {
              setForm(
                switchOrganizeSuperProjectMode(
                  form,
                  "new_thread",
                  threadPrimaryProjectId,
                  item.proposedPrimaryProjectId,
                ),
              );
              submission.clearError();
            }}
          >
            <T>Create new Super Project</T>
          </Button>
        </div>

        <div className="space-y-1">
          <label
            htmlFor={`project-action-org-title-${item.id}`}
            className="block text-2xs font-medium text-muted-foreground"
          >
            <T>Super Project title</T>
          </label>
          <Input
            id={`project-action-org-title-${item.id}`}
            size="compact"
            disabled={submission.responseDisabled}
            value={form.title}
            placeholder={gt("Super Project title")}
            onChange={(event) => {
              setForm({ ...form, title: event.target.value });
              submission.clearError();
            }}
          />
        </div>

        <div className="space-y-1">
          <div className="flex items-center justify-between text-2xs text-muted-foreground">
            <span className="font-medium">
              <T>Projects</T>
            </span>
            <span>
              <T>
                <Var>{form.managedProjectIds.length + (form.primaryProjectId ? 1 : 0)}</Var>{" "}
                selected
              </T>
            </span>
          </div>
          <div className="max-h-32 space-y-0.5 overflow-y-auto rounded-lg border border-border/60 bg-background/40 p-1">
            {envProjects.map((project) => {
              const isPrimary = project.id === form.primaryProjectId;
              const isChecked = isPrimary || form.managedProjectIds.includes(project.id);
              const atLimit =
                !isChecked && form.managedProjectIds.length >= THREAD_MANAGED_PROJECTS_MAX;
              return (
                <div
                  key={project.id}
                  className="flex min-w-0 items-center gap-1.5 rounded-md px-1.5 py-1 hover:bg-muted/35"
                >
                  <button
                    type="button"
                    role="checkbox"
                    aria-checked={isChecked}
                    disabled={submission.responseDisabled || isPrimary || atLimit}
                    onClick={() => setForm(toggleOrganizeSuperProject(form, project.id))}
                    className={cn(
                      "flex min-w-0 flex-1 items-center gap-2 text-left",
                      submission.responseDisabled || isPrimary || atLimit
                        ? "cursor-default"
                        : "cursor-pointer",
                    )}
                  >
                    <CheckboxMark checked={isChecked} variant="contrast" />
                    <ProjectFavicon project={project} className="size-3.5 shrink-0" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-xs font-medium text-foreground">
                        {project.title}
                      </span>
                      <span className="block truncate text-2xs text-muted-foreground">
                        {formatShortWorkspacePath(project.workspaceRoot)}
                      </span>
                    </span>
                  </button>
                  {project.id === leadingProjectId ? (
                    <span className="shrink-0 rounded bg-primary/15 px-1.5 py-0.5 text-2xs font-medium text-primary">
                      <T>Primary</T>
                    </span>
                  ) : form.mode === "new_thread" && isChecked ? (
                    <Button
                      size="micro"
                      variant="ghost"
                      disabled={submission.responseDisabled}
                      onClick={() => setForm(makeOrganizeSuperProjectPrimary(form, project.id))}
                    >
                      <T>Make primary</T>
                    </Button>
                  ) : null}
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </ProjectActionBannerShell>
  );
});
