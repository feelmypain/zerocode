import * as Schema from "effect/Schema";

import {
  NonNegativeInt,
  ProjectId,
  THREAD_MANAGED_PROJECTS_MAX,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "./baseSchemas.ts";

export const ProjectActionKind = Schema.Literals([
  "create_project",
  "delete_project",
  "organize_super_project",
]);
export type ProjectActionKind = typeof ProjectActionKind.Type;

export const ProjectActionRequestStatus = Schema.Literals([
  "pending",
  "approved",
  "declined",
  "cancelled",
]);
export type ProjectActionRequestStatus = typeof ProjectActionRequestStatus.Type;

export const ProjectActionOrganizeMode = Schema.Literals(["current_thread", "new_thread"]);
export type ProjectActionOrganizeMode = typeof ProjectActionOrganizeMode.Type;

export const ProjectActionWorkspaceMode = Schema.Literals(["managed", "custom"]);
export type ProjectActionWorkspaceMode = typeof ProjectActionWorkspaceMode.Type;

export const ProjectActionRequestAnswerInput = Schema.Struct({
  threadId: ThreadId,
  turnItemId: TurnItemId,
  answer: Schema.Union([
    Schema.Struct({
      type: Schema.Literal("approve_create"),
      title: TrimmedNonEmptyString,
      workspaceMode: ProjectActionWorkspaceMode,
      workspaceRoot: Schema.optional(TrimmedNonEmptyString),
      createWorkspaceRootIfMissing: Schema.optional(Schema.Boolean),
      attachToThread: Schema.Boolean,
    }),
    Schema.Struct({
      type: Schema.Literal("approve_delete"),
      deleteFilesOnDisk: Schema.Boolean,
    }),
    Schema.Struct({
      type: Schema.Literal("approve_organize"),
      mode: ProjectActionOrganizeMode,
      title: Schema.optional(TrimmedNonEmptyString),
      primaryProjectId: Schema.optional(ProjectId),
      managedProjectIds: Schema.Array(ProjectId).check(
        Schema.isMaxLength(THREAD_MANAGED_PROJECTS_MAX),
      ),
    }),
    Schema.Struct({
      type: Schema.Literal("decline"),
    }),
  ]),
});
export type ProjectActionRequestAnswerInput = typeof ProjectActionRequestAnswerInput.Type;

export const PROJECT_ACTION_REQUEST_UNAPPROVED_NOTE = {
  declined:
    "The user declined this project change in the confirmation popup. Do not retry automatically; continue or ask how they'd like to proceed.",
  cancelled:
    "The confirmation popup closed before the user answered. Ask again only if the user still wants this project change.",
  timed_out:
    "The user did not respond to the confirmation popup in time. Ask again only if they still want this project change.",
} as const;

const PROJECT_ACTION_REQUEST_FAILURE_MESSAGES = {
  load_failed: "Could not load the project request.",
  not_found: "This project request no longer exists.",
  already_answered: "This project request was already answered.",
  agent_stopped: "The agent that asked has stopped, so this action can't be applied.",
  action_mismatch: "This response does not match the requested project action.",
  invalid_input: "Enter a valid project name and settings.",
  workspace_required: "Enter a folder path or switch to a ZeroCode-managed folder.",
  workspace_conflict: "That folder is already registered to another project.",
  project_not_found: "One of the selected projects no longer exists.",
  scratch_protected:
    'The built-in "No project" workspace cannot be deleted or attached as a subproject.',
  primary_protected: "The active thread's primary project cannot be deleted from inside it.",
  too_many_projects: "A Super Project can manage at most 16 additional projects.",
  unsafe_disk_delete:
    "That folder cannot be deleted from disk safely. Uncheck disk deletion to unregister the project instead.",
  execution_failed: "Could not complete the project action.",
  record_failed: "The project action finished, but updating the thread record failed.",
} as const;

export const ProjectActionRequestFailureReason = Schema.Literals(
  Object.keys(PROJECT_ACTION_REQUEST_FAILURE_MESSAGES) as Array<
    keyof typeof PROJECT_ACTION_REQUEST_FAILURE_MESSAGES
  >,
);
export type ProjectActionRequestFailureReason = typeof ProjectActionRequestFailureReason.Type;

export class ProjectActionRequestError extends Schema.TaggedError<ProjectActionRequestError>()(
  "ProjectActionRequestError",
  {
    reason: ProjectActionRequestFailureReason,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return PROJECT_ACTION_REQUEST_FAILURE_MESSAGES[this.reason];
  }
}

export const OrchestrationV2ProjectActionRequestPayloadFields = {
  actionKind: ProjectActionKind,
  actionStatus: ProjectActionRequestStatus,
  reason: Schema.optional(Schema.String),
  proposedTitle: Schema.optional(Schema.String),
  proposedWorkspaceRoot: Schema.optional(Schema.String),
  proposedCreateIfMissing: Schema.optional(Schema.Boolean),
  proposedAttachToThread: Schema.optional(Schema.Boolean),
  managedProjectsRoot: Schema.optional(Schema.String),
  targetProjectId: Schema.optional(ProjectId),
  targetProjectTitle: Schema.optional(Schema.String),
  targetWorkspaceRoot: Schema.optional(Schema.String),
  targetIsManagedInThread: Schema.optional(Schema.Boolean),
  targetThreadCount: Schema.optional(NonNegativeInt),
  organizeMode: Schema.optional(ProjectActionOrganizeMode),
  proposedPrimaryProjectId: Schema.optional(ProjectId),
  proposedManagedProjectIds: Schema.optional(Schema.Array(ProjectId)),
  resultProjectId: Schema.optional(ProjectId),
  resultTitle: Schema.optional(Schema.String),
  resultWorkspaceRoot: Schema.optional(Schema.String),
  resultAttachedToThread: Schema.optional(Schema.Boolean),
  resultCommitError: Schema.optional(Schema.String),
  resultDeletedFilesOnDisk: Schema.optional(Schema.Boolean),
  resultDetachedFromThread: Schema.optional(Schema.Boolean),
  resultThreadId: Schema.optional(ThreadId),
  resultPrimaryProjectId: Schema.optional(ProjectId),
  resultManagedProjectIds: Schema.optional(Schema.Array(ProjectId)),
} as const;

export const OrchestrationV2ProjectActionRequestFields = {
  type: Schema.Literal("project_action_request"),
  ...OrchestrationV2ProjectActionRequestPayloadFields,
} as const;
