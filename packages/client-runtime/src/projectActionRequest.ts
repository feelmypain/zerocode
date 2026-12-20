import {
  normalizeManagedProjectIds,
  THREAD_MANAGED_PROJECTS_MAX,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  type ProjectActionOrganizeMode,
  type ProjectActionRequestAnswerInput,
  type ProjectActionWorkspaceMode,
  type ProjectId,
  type RunId,
} from "@zerocode/contracts";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import { errorDisplayMessage } from "./errors/translatable.ts";
import type { ThreadStructureVisibleTurnItem } from "./state/models.ts";

export type ProjectActionRequestItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "project_action_request" }
>;

export type ProjectActionRequestDisplay =
  | { readonly kind: "pending" }
  | { readonly kind: "pending-elsewhere"; readonly label: string }
  | {
      readonly kind: "answered";
      readonly outcome: Exclude<ProjectActionRequestItem["actionStatus"], "pending">;
      readonly label: string;
    };

export interface CreateProjectActionFormState {
  readonly title: string;
  readonly workspaceMode: ProjectActionWorkspaceMode;
  readonly workspaceRoot: string;
  readonly createIfMissing: boolean;
  readonly attachToThread: boolean;
}

export interface OrganizeSuperProjectFormState {
  readonly mode: ProjectActionOrganizeMode;
  readonly title: string;
  readonly primaryProjectId: ProjectId | undefined;
  readonly managedProjectIds: ReadonlyArray<ProjectId>;
}

const LIVE_RUN_STATUSES = new Set<OrchestrationV2Run["status"]>([
  "preparing",
  "starting",
  "running",
  "waiting",
]);

export function initialCreateProjectActionForm(
  item: ProjectActionRequestItem,
  isSubagentThread: boolean,
): CreateProjectActionFormState {
  return {
    title: item.proposedTitle ?? "",
    workspaceMode:
      item.proposedWorkspaceRoot !== undefined && item.proposedWorkspaceRoot.trim().length > 0
        ? "custom"
        : "managed",
    workspaceRoot: item.proposedWorkspaceRoot ?? "",
    createIfMissing: item.proposedCreateIfMissing ?? true,
    attachToThread: !isSubagentThread && item.proposedAttachToThread === true,
  };
}

export function canConfirmCreateProjectAction(form: CreateProjectActionFormState): boolean {
  return (
    form.title.trim().length > 0 &&
    (form.workspaceMode === "managed" || form.workspaceRoot.trim().length > 0)
  );
}

export function buildCreateProjectActionAnswer(
  form: CreateProjectActionFormState,
  isSubagentThread: boolean,
): Extract<ProjectActionRequestAnswerInput["answer"], { readonly type: "approve_create" }> {
  return {
    type: "approve_create",
    title: form.title.trim(),
    workspaceMode: form.workspaceMode,
    ...(form.workspaceMode === "custom"
      ? {
          workspaceRoot: form.workspaceRoot.trim(),
          createWorkspaceRootIfMissing: form.createIfMissing,
        }
      : {}),
    attachToThread: !isSubagentThread && form.attachToThread,
  };
}

export function initialOrganizeSuperProjectForm(
  item: ProjectActionRequestItem,
  isSubagentThread: boolean,
): OrganizeSuperProjectFormState {
  return {
    mode: isSubagentThread ? "new_thread" : (item.organizeMode ?? "current_thread"),
    title: item.proposedTitle ?? "",
    primaryProjectId: item.proposedPrimaryProjectId,
    managedProjectIds: normalizeManagedProjectIds(
      item.proposedManagedProjectIds ?? [],
      item.proposedPrimaryProjectId,
    ),
  };
}

export function visibleOrganizeSuperProjectForm(
  form: OrganizeSuperProjectFormState,
  scratchProjectId: ProjectId | null | undefined,
): OrganizeSuperProjectFormState {
  if (!scratchProjectId) return form;
  const primaryProjectId =
    form.primaryProjectId === scratchProjectId ? undefined : form.primaryProjectId;
  const managedProjectIds = form.managedProjectIds.filter((id) => id !== scratchProjectId);
  if (form.mode === "new_thread" && !primaryProjectId && managedProjectIds.length > 0) {
    return {
      ...form,
      primaryProjectId: managedProjectIds[0],
      managedProjectIds: managedProjectIds.slice(1),
    };
  }
  return { ...form, primaryProjectId, managedProjectIds };
}

export function switchOrganizeSuperProjectMode(
  form: OrganizeSuperProjectFormState,
  nextMode: ProjectActionOrganizeMode,
  threadPrimaryProjectId: ProjectId | null | undefined,
  fallbackPrimaryProjectId: ProjectId | undefined,
): OrganizeSuperProjectFormState {
  if (nextMode === "new_thread") {
    return { ...form, mode: "new_thread" };
  }
  const currentPrimary = threadPrimaryProjectId ?? fallbackPrimaryProjectId;
  if (currentPrimary === form.primaryProjectId) {
    return { ...form, mode: "current_thread" };
  }
  return {
    ...form,
    mode: "current_thread",
    primaryProjectId: currentPrimary,
    managedProjectIds: normalizeManagedProjectIds(
      [...(form.primaryProjectId ? [form.primaryProjectId] : []), ...form.managedProjectIds],
      currentPrimary,
    ),
  };
}

export function toggleOrganizeSuperProject(
  form: OrganizeSuperProjectFormState,
  projectId: ProjectId,
): OrganizeSuperProjectFormState {
  if (projectId === form.primaryProjectId) return form;
  const normalized = normalizeManagedProjectIds(form.managedProjectIds, form.primaryProjectId);
  if (normalized.includes(projectId)) {
    return { ...form, managedProjectIds: normalized.filter((id) => id !== projectId) };
  }
  if (normalized.length >= THREAD_MANAGED_PROJECTS_MAX) return form;
  return { ...form, managedProjectIds: [...normalized, projectId] };
}

export function makeOrganizeSuperProjectPrimary(
  form: OrganizeSuperProjectFormState,
  nextPrimaryId: ProjectId,
): OrganizeSuperProjectFormState {
  if (form.mode !== "new_thread" || nextPrimaryId === form.primaryProjectId) {
    return form;
  }
  const normalized = normalizeManagedProjectIds(form.managedProjectIds, form.primaryProjectId);
  return {
    ...form,
    primaryProjectId: nextPrimaryId,
    managedProjectIds: normalizeManagedProjectIds(
      [
        ...(form.primaryProjectId ? [form.primaryProjectId] : []),
        ...normalized.filter((id) => id !== nextPrimaryId),
      ],
      nextPrimaryId,
    ),
  };
}

export function canConfirmOrganizeSuperProject(form: OrganizeSuperProjectFormState): boolean {
  return (
    form.mode === "current_thread" ||
    (form.primaryProjectId !== undefined && form.title.trim().length > 0)
  );
}

export function buildOrganizeSuperProjectAnswer(
  form: OrganizeSuperProjectFormState,
): Extract<ProjectActionRequestAnswerInput["answer"], { readonly type: "approve_organize" }> {
  const trimmedTitle = form.title.trim();
  return {
    type: "approve_organize",
    mode: form.mode,
    ...(trimmedTitle.length > 0 ? { title: trimmedTitle } : {}),
    ...(form.mode === "new_thread" && form.primaryProjectId !== undefined
      ? { primaryProjectId: form.primaryProjectId }
      : {}),
    managedProjectIds: normalizeManagedProjectIds(form.managedProjectIds, form.primaryProjectId),
  };
}

export function pendingProjectActionRequestsForThread(input: {
  readonly turnItems: ReadonlyArray<ThreadStructureVisibleTurnItem>;
  readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "status">>;
}): Array<ProjectActionRequestItem> {
  const liveRunIds = new Set<RunId>(
    input.runs.filter((run) => LIVE_RUN_STATUSES.has(run.status)).map((run) => run.id),
  );
  const pending: Array<ProjectActionRequestItem> = [];
  for (const projected of input.turnItems) {
    if (projected.visibility !== "local") continue;
    const { item } = projected;
    if (
      item.type === "project_action_request" &&
      item.actionStatus === "pending" &&
      item.runId !== null &&
      liveRunIds.has(item.runId)
    ) {
      pending.push(item);
    }
  }
  return pending;
}

export function projectActionRequestHeadline(
  item: ProjectActionRequestItem,
  resolve: MFunctionType = mFallback,
): string {
  switch (item.actionKind) {
    case "create_project": {
      const name = item.resultTitle ?? item.proposedTitle ?? resolve(msg("project"));
      const attached =
        item.actionStatus === "approved"
          ? item.resultAttachedToThread === true
          : item.proposedAttachToThread === true;
      return attached
        ? resolve(msg("Create subproject {name}", { name }))
        : resolve(msg("Create project {name}", { name }));
    }
    case "delete_project": {
      const name = item.targetProjectTitle ?? item.targetProjectId ?? resolve(msg("project"));
      return resolve(msg("Delete project {name}", { name }));
    }
    case "organize_super_project": {
      const name = item.resultTitle ?? item.proposedTitle;
      if (item.organizeMode === "new_thread") {
        return name
          ? resolve(msg("Create Super Project {name}", { name }))
          : resolve(msg("Create Super Project"));
      }
      return name
        ? resolve(msg("Update Super Project {name}", { name }))
        : resolve(msg("Update Super Project"));
    }
  }
}

export function projectActionRequestDisplay(
  item: ProjectActionRequestItem,
  visibility: OrchestrationV2ProjectedTurnItem["visibility"],
  resolve: MFunctionType = mFallback,
  scratchProjectId?: ProjectId | null,
): ProjectActionRequestDisplay {
  if (item.actionStatus === "pending") {
    return visibility === "local"
      ? { kind: "pending" }
      : {
          kind: "pending-elsewhere",
          label: resolve(msg("Waiting for confirmation in source thread")),
        };
  }
  if (item.actionStatus === "declined") {
    return { kind: "answered", outcome: "declined", label: resolve(msg("Cancelled")) };
  }
  if (item.actionStatus === "cancelled") {
    return { kind: "answered", outcome: "cancelled", label: resolve(msg("Closed")) };
  }
  switch (item.actionKind) {
    case "create_project":
      return {
        kind: "answered",
        outcome: "approved",
        label: item.resultAttachedToThread
          ? resolve(msg("Created & added to Super Project"))
          : resolve(msg("Created")),
      };
    case "delete_project":
      return {
        kind: "answered",
        outcome: "approved",
        label: item.resultDeletedFilesOnDisk
          ? resolve(msg("Deleted (files removed)"))
          : resolve(msg("Deleted (files kept)")),
      };
    case "organize_super_project": {
      const primary = item.resultPrimaryProjectId ?? item.proposedPrimaryProjectId;
      const total =
        (scratchProjectId && scratchProjectId === primary ? 0 : 1) +
        (item.resultManagedProjectIds?.filter((id) => id !== scratchProjectId).length ?? 0);
      return {
        kind: "answered",
        outcome: "approved",
        label:
          item.organizeMode === "new_thread"
            ? resolve(
                msg(
                  "{count, plural, one {Created ({count} project)} other {Created ({count} projects)}}",
                  { count: total },
                ),
              )
            : resolve(
                msg(
                  "{count, plural, one {Updated ({count} project)} other {Updated ({count} projects)}}",
                  { count: total },
                ),
              ),
      };
    }
  }
}

const USER_FACING_FAILURE_TAGS = new Set([
  "ProjectActionRequestError",
  "EnvironmentAuthorizationError",
]);

export function projectActionRequestFailureMessage(
  failure: unknown,
  resolve: MFunctionType = mFallback,
): string {
  if (
    typeof failure === "object" &&
    failure !== null &&
    "_tag" in failure &&
    typeof failure._tag === "string" &&
    USER_FACING_FAILURE_TAGS.has(failure._tag) &&
    "message" in failure &&
    typeof failure.message === "string" &&
    failure.message.trim().length > 0
  ) {
    return errorDisplayMessage(failure, resolve) ?? failure.message;
  }
  return resolve(msg("Could not complete the project action. Try again."));
}
