import { McpAttachmentInput } from "../attachment/input.ts";
import {
  clampedPositiveInt,
  ManagedProjectIds,
  NonNegativeInt,
  ModelSelection,
  TrimmedNonEmptyString,
  ThreadId,
  RunId,
  OrchestrationV2DelegatedFrom,
  OrchestrationV2WorkflowOrigin,
  OrchestrationV2RunStatus,
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
  RuntimeMode,
  ProviderInteractionMode,
  Project,
  ProjectActionOrganizeMode,
  ProjectCreatePayload,
  ProjectUpdatePayload,
  ProjectId,
  OrchestratorMcpClientRequestId,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  SourceControlCloneRepositoryInput,
  SourceControlCloneRepositoryResult,
} from "@zerocode/contracts";
import * as FileSystem from "effect/FileSystem";
import * as DocumentText from "../../../provider/DocumentText.ts";
import * as ServerConfig from "../../../config.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as ThreadLaunchService from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ProjectActionRequests from "../../../project/ProjectActionRequests.ts";
import * as ProjectCloneTracker from "../../../project/ProjectCloneTracker.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as SourceControlRepositoryService from "../../../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  success: Project,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ProjectService.ProjectService,
    ServerSettings.ServerSettingsService,
    SecureRandom.SecureRandom,
  ],
};
const ProjectListTool = Tool.make("zerocode_project_list", {
  ...shared,
  description: "List projects. Pages can shift.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    cursor: Schema.optional(NonNegativeInt),
    limit: Schema.optional(clampedPositiveInt(100)),
  }),
  success: Schema.Struct({
    projects: Schema.Array(Project),
    nextCursor: Schema.NullOr(NonNegativeInt),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
const ProjectReadTool = Tool.make("zerocode_project_read", {
  ...shared,
  description: "Read one project: workspace and saved scripts.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: ProjectId,
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
const ProjectCreateTool = Tool.make("zerocode_project_create", {
  ...shared,
  description:
    "Create or register a project (or Super Project subproject). Omit `workspaceRoot` so ZeroCode creates a managed git repo from `title`; pass `workspaceRoot` for a predefined path. In a thread, opens an inline confirmation popup so the user can review/edit name, path, and `attachToThread` (defaults true in a Super Project).",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    ...ProjectCreatePayload.fields,
    workspaceRoot: Schema.optional(ProjectCreatePayload.fields.workspaceRoot),
    attachToThread: Schema.optional(Schema.Boolean).annotate({
      description:
        "Attach the created project under this thread's Super Project (defaults true in a Super Project).",
    }),
    reason: Schema.optional(Schema.String).annotate({
      description: "Short note shown in the confirmation popup.",
    }),
  }),
  success: Schema.Struct({
    ...Project.fields,
    commitError: Schema.optional(Schema.String),
    attachedToThread: Schema.optional(Schema.Boolean),
    managedProjectIds: Schema.optional(Schema.Array(ProjectId)),
  }),
  dependencies: [
    ...shared.dependencies,
    ManagedProjectFolders.ManagedProjectFolders,
    ProjectActionRequests.ProjectActionRequests,
  ],
}).annotate(Tool.Destructive, true);
const ProjectUpdateTool = Tool.make("zerocode_project_update", {
  ...shared,
  description: "Update one project's settings. Omitted fields are unchanged.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: ProjectId,
    ...ProjectUpdatePayload.fields,
  }),
}).annotate(Tool.Destructive, true);
const ProjectDeleteTool = Tool.make("zerocode_project_delete", {
  ...shared,
  description:
    "Delete a project. In a thread, opens a confirmation popup (keeps files on disk unless the user opts in; detaches from Super Projects). Outside a thread, nonempty needs `force: true`.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: ProjectId,
    force: Schema.optionalKey(Schema.Boolean),
    reason: Schema.optional(Schema.String).annotate({
      description: "Short note shown in the confirmation popup.",
    }),
  }),
  success: Schema.Struct({
    ...Project.fields,
    detachedFromThread: Schema.optional(Schema.Boolean),
    deletedFilesOnDisk: Schema.optional(Schema.Boolean),
  }),
  dependencies: [
    ...shared.dependencies,
    ProjectCloneTracker.ProjectCloneTracker,
    ManagedProjectFolders.ManagedProjectFolders,
    ProjectActionRequests.ProjectActionRequests,
  ],
}).annotate(Tool.Destructive, true);
const SuperProjectOrganizeTool = Tool.make("zerocode_super_project_organize", {
  ...shared,
  description:
    "Create a new Super Project (`mode:'new_thread'`) or reorganize projects under this thread (`mode:'current_thread'`). Opens an inline confirmation popup so the user can review/edit title, primary project, and subprojects.",
  parameters: Schema.Struct({
    mode: Schema.optional(ProjectActionOrganizeMode).annotate({
      description:
        "'current_thread' (default) updates this thread; 'new_thread' creates a new Super Project.",
    }),
    title: Schema.optional(TrimmedNonEmptyString),
    primaryProjectId: Schema.optional(ProjectId).annotate({
      description: "Primary project for mode:'new_thread' (defaults to current thread's project).",
    }),
    addProjectIds: Schema.optional(ManagedProjectIds),
    removeProjectIds: Schema.optional(ManagedProjectIds),
    managedProjectIds: Schema.optional(ManagedProjectIds).annotate({
      description: "Full list of additional subprojects (replaces existing list).",
    }),
    reason: Schema.optional(Schema.String),
  }),
  success: Schema.Struct({
    status: Schema.Literals(["completed", "declined", "cancelled", "timed_out"]),
    mode: ProjectActionOrganizeMode,
    threadId: Schema.optional(ThreadId),
    link: Schema.optional(Schema.String),
    title: Schema.optional(Schema.String),
    primaryProjectId: Schema.optional(ProjectId),
    managedProjectIds: Schema.optional(Schema.Array(ProjectId)),
    note: Schema.optional(Schema.String),
  }),
  dependencies: [...shared.dependencies, ProjectActionRequests.ProjectActionRequests],
})
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);
const ProjectCloneTool = Tool.make("zerocode_project_clone", {
  ...shared,
  description:
    "Clone a repository (`destinationPath` new or empty). Register after with `zerocode_project_create`, with the same `environmentId`.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    ...SourceControlCloneRepositoryInput.fields,
  }),
  success: SourceControlCloneRepositoryResult,
  dependencies: [
    ...shared.dependencies,
    SourceControlRepositoryService.SourceControlRepositoryService,
  ],
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);
const ThreadLaunchTool = Tool.make("zerocode_thread_launch", {
  ...shared,
  description:
    "Create a top-level thread in its workspace before starting. Task in `message`. Omit `projectId`, model and modes to inherit yours (outside a thread, pass `projectId` or `scratch`); modes cannot exceed yours. Pass `managedProjectIds` (max 16) to manage additional projects alongside the primary project. On error or lost reply, reuse `clientRequestId`. Follow it with `zerocode_thread_read` or `zerocode_thread_wait`. Mention it with its `link`.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: Schema.optional(ProjectId),
    managedProjectIds: Schema.optional(ManagedProjectIds).annotate({
      description:
        "Additional projectIds this thread manages alongside the primary project (max 16).",
    }),
    scratch: Schema.optional(
      Schema.Boolean.annotate({
        description:
          "No project: a new Scratch folder. Not with `projectId` or `workspaceStrategy`.",
      }),
    ),
    title: TrimmedNonEmptyString,
    generateTitle: Schema.optional(Schema.Boolean),
    modelSelection: Schema.optional(ModelSelection),
    runtimeMode: Schema.optional(RuntimeMode),
    interactionMode: Schema.optional(ProviderInteractionMode),
    workspaceStrategy: Schema.optional(
      OrchestrationV2ThreadLaunchWorkspaceStrategy.annotate({
        description:
          "'worktree': new checkout from `baseRef`. Honor a requested base. Otherwise, independent work uses the default branch as `remote/branch` (e.g. `origin/main`) with `startFromOrigin: true`; with no remote, use the local default branch. Required unpublished commits and dependent or stacked work use their local base with `startFromOrigin: false`. 'existing_worktree': bind `worktreePath`, a project worktree. 'root': project checkout, the default, not your worktree. Uncommitted edits are not copied.",
      }),
    ),
    message: Schema.optional(
      Schema.String.check(Schema.isMaxLength(120000)).annotate({
        description: "First prompt. Omit it and `attachments` for idle.",
      }),
    ),
    attachments: Schema.optional(Schema.Array(McpAttachmentInput).check(Schema.isMaxLength(8))),
    outputSchema: Schema.optional(
      Schema.Record(Schema.String, Schema.Json).annotate({
        description: "As in `zerocode_thread_send`. Needs `message`.",
      }),
    ),
    clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
    /** Set by a linked environment launching its agent's delegated task here; ignored otherwise. */
    delegatedFrom: Schema.optional(OrchestrationV2DelegatedFrom),
    /** Set by a linked environment whose workflow run this thread is a step of; ignored otherwise. */
    workflowRun: Schema.optional(OrchestrationV2WorkflowOrigin),
  }),
  success: Schema.Struct({
    threadId: ThreadId,
    link: Schema.optional(Schema.String),
    projectId: ProjectId,
    managedProjectIds: Schema.optional(Schema.Array(ProjectId)),
    modelSelection: ModelSelection,
    runId: Schema.NullOr(RunId),
    status: Schema.NullOr(OrchestrationV2RunStatus),
  }),
  dependencies: [
    ...shared.dependencies,
    ThreadLaunchService.ThreadLaunchService,
    ManagedProjectFolders.ManagedProjectFolders,
    GitVcsDriver.GitVcsDriver,
    FileSystem.FileSystem,
    ServerConfig.ServerConfig,
    ServerSettings.ServerSettingsService,
    ProviderRegistry.ProviderRegistry,
    DocumentText.DocumentText,
    Digest.Digest,
  ],
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

export const ProjectToolkit = Toolkit.make(
  ThreadLaunchTool,
  ProjectListTool,
  ProjectReadTool,
  ProjectCreateTool,
  ProjectUpdateTool,
  ProjectDeleteTool,
  SuperProjectOrganizeTool,
  ProjectCloneTool,
);
