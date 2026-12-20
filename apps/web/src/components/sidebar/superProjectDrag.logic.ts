import { isScratchProject } from "@zerocode/client-runtime/state/projects";
import {
  normalizeManagedProjectIds,
  THREAD_MANAGED_PROJECTS_MAX,
  type EnvironmentId,
  type ProjectIconOverride,
  type ProjectId,
  type ScopedThreadRef,
} from "@zerocode/contracts";

export interface SuperProjectCandidateProject {
  readonly id: ProjectId;
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly archivedAt?: string | null | undefined;
  readonly isScratch?: boolean | undefined;
  readonly projectIcon?: ProjectIconOverride | null | undefined;
  readonly faviconPath?: string | null | undefined;
}

export type SuperProjectDragSource =
  | {
      readonly kind: "project";
      readonly projectKey: string;
      readonly displayName: string;
      readonly memberProjects: ReadonlyArray<SuperProjectCandidateProject>;
      readonly originThreadKey?: string | undefined;
    }
  | {
      readonly kind: "super-project-member";
      readonly sourceThreadRef: ScopedThreadRef;
      readonly sourceThreadKey: string;
      readonly project: SuperProjectCandidateProject;
      readonly isPrimary: boolean;
    };

export type SuperProjectMergeIneligibleReason =
  | "same-project"
  | "different-environment"
  | "scratch-project"
  | "archived-project"
  | "no-permission";

export type SuperProjectMergePlan =
  | {
      readonly kind: "merge";
      readonly environmentId: EnvironmentId;
      readonly sourceProject: SuperProjectCandidateProject;
      readonly targetProject: SuperProjectCandidateProject;
    }
  | {
      readonly kind: "ineligible";
      readonly reason: SuperProjectMergeIneligibleReason;
    };

export type SuperProjectAttachIneligibleReason =
  | "subagent"
  | "different-environment"
  | "already-in-thread"
  | "scratch-project"
  | "archived-project"
  | "limit-reached"
  | "no-permission";

export type SuperProjectAttachPlan =
  | {
      readonly kind: "attach";
      readonly environmentId: EnvironmentId;
      readonly project: SuperProjectCandidateProject;
      readonly nextManagedProjectIds: ReadonlyArray<ProjectId>;
      readonly createsSuperProject: boolean;
    }
  | {
      readonly kind: "ineligible";
      readonly reason: SuperProjectAttachIneligibleReason;
    };

export type SuperProjectRemovalPlan =
  | { readonly kind: "noop" }
  | {
      readonly kind: "dissolve-kept-single";
      readonly remainingProjectId: ProjectId;
    }
  | {
      readonly kind: "update";
      readonly nextPrimaryProjectId: ProjectId;
      readonly nextManagedProjectIds: ReadonlyArray<ProjectId>;
      readonly movingPrimary: boolean;
    }
  | {
      readonly kind: "last-project-remaining";
      readonly remainingProjectId: ProjectId;
      readonly removedProjectId: ProjectId;
      readonly removingPrimary: boolean;
    };

const SUPER_PROJECT_TITLE_MAX_LENGTH = 120;

const MERGE_REASON_PRIORITY: Record<SuperProjectMergeIneligibleReason, number> = {
  "different-environment": 0,
  "same-project": 1,
  "scratch-project": 2,
  "archived-project": 3,
  "no-permission": 4,
};

const ATTACH_REASON_PRIORITY: Record<SuperProjectAttachIneligibleReason, number> = {
  "different-environment": 0,
  "scratch-project": 1,
  "archived-project": 2,
  "already-in-thread": 3,
  "limit-reached": 4,
  "no-permission": 5,
  subagent: 6,
};

function isCandidateScratchProject(
  project: SuperProjectCandidateProject,
  scratchWorkspaceRoot: string | null | undefined,
): boolean {
  if (project.isScratch === true) {
    return true;
  }
  if (!scratchWorkspaceRoot) {
    return false;
  }
  return (
    project.workspaceRoot === scratchWorkspaceRoot ||
    isScratchProject({ workspaceRoot: project.workspaceRoot }, scratchWorkspaceRoot)
  );
}

function isCandidateArchivedProject(project: SuperProjectCandidateProject): boolean {
  return project.archivedAt != null;
}

export function resolveProjectMergePair(input: {
  readonly sourceProjects: ReadonlyArray<SuperProjectCandidateProject>;
  readonly targetProjects: ReadonlyArray<SuperProjectCandidateProject>;
  readonly scratchWorkspaceRootByEnv: ReadonlyMap<EnvironmentId, string | null>;
  readonly canOperateEnv: (envId: EnvironmentId) => boolean;
}): SuperProjectMergePlan {
  let bestReason: SuperProjectMergeIneligibleReason = "different-environment";
  const recordReason = (reason: SuperProjectMergeIneligibleReason) => {
    if (MERGE_REASON_PRIORITY[reason] > MERGE_REASON_PRIORITY[bestReason]) {
      bestReason = reason;
    }
  };

  for (const targetProject of input.targetProjects) {
    for (const sourceProject of input.sourceProjects) {
      if (sourceProject.environmentId !== targetProject.environmentId) {
        continue;
      }
      if (sourceProject.id === targetProject.id) {
        recordReason("same-project");
        continue;
      }
      const environmentId = targetProject.environmentId;
      const scratchRoot = input.scratchWorkspaceRootByEnv.get(environmentId) ?? null;
      if (
        isCandidateScratchProject(sourceProject, scratchRoot) ||
        isCandidateScratchProject(targetProject, scratchRoot)
      ) {
        recordReason("scratch-project");
        continue;
      }
      if (isCandidateArchivedProject(sourceProject) || isCandidateArchivedProject(targetProject)) {
        recordReason("archived-project");
        continue;
      }
      if (!input.canOperateEnv(environmentId)) {
        recordReason("no-permission");
        continue;
      }
      return {
        kind: "merge",
        environmentId,
        sourceProject,
        targetProject,
      };
    }
  }

  return {
    kind: "ineligible",
    reason: bestReason,
  };
}

export function resolveAttachProjectToThread(input: {
  readonly sourceProjects: ReadonlyArray<SuperProjectCandidateProject>;
  readonly thread: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly managedProjectIds: ReadonlyArray<ProjectId>;
    readonly isSubagent: boolean;
  };
  readonly scratchWorkspaceRoot: string | null;
  readonly canOperate: boolean;
}): SuperProjectAttachPlan {
  if (input.thread.isSubagent) {
    return { kind: "ineligible", reason: "subagent" };
  }

  const existingManagedIds = normalizeManagedProjectIds(
    input.thread.managedProjectIds,
    input.thread.projectId,
  );
  const existingProjectIds = new Set<ProjectId>([input.thread.projectId, ...existingManagedIds]);

  let bestReason: SuperProjectAttachIneligibleReason = "different-environment";
  const recordReason = (reason: SuperProjectAttachIneligibleReason) => {
    if (ATTACH_REASON_PRIORITY[reason] > ATTACH_REASON_PRIORITY[bestReason]) {
      bestReason = reason;
    }
  };

  for (const project of input.sourceProjects) {
    if (project.environmentId !== input.thread.environmentId) {
      continue;
    }
    if (existingProjectIds.has(project.id)) {
      recordReason("already-in-thread");
      continue;
    }
    if (isCandidateScratchProject(project, input.scratchWorkspaceRoot)) {
      recordReason("scratch-project");
      continue;
    }
    if (isCandidateArchivedProject(project)) {
      recordReason("archived-project");
      continue;
    }
    if (existingManagedIds.length >= THREAD_MANAGED_PROJECTS_MAX) {
      recordReason("limit-reached");
      continue;
    }
    if (!input.canOperate) {
      recordReason("no-permission");
      continue;
    }
    return {
      kind: "attach",
      environmentId: input.thread.environmentId,
      project,
      nextManagedProjectIds: [...existingManagedIds, project.id],
      createsSuperProject: existingManagedIds.length === 0,
    };
  }

  return {
    kind: "ineligible",
    reason: bestReason,
  };
}

export function resolveAttachableSuperProjects<
  TThread extends {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly managedProjectIds: ReadonlyArray<ProjectId>;
    readonly lineage?: { readonly relationshipToParent?: string | null | undefined } | undefined;
  },
>(input: {
  readonly sourceProjects: ReadonlyArray<SuperProjectCandidateProject>;
  readonly superProjectThreads: ReadonlyArray<TThread>;
  readonly scratchWorkspaceRootByEnv: ReadonlyMap<EnvironmentId, string | null>;
  readonly canOperateEnv: (envId: EnvironmentId) => boolean;
}): Array<{
  readonly thread: TThread;
  readonly plan: Extract<SuperProjectAttachPlan, { readonly kind: "attach" }>;
}> {
  const results: Array<{
    readonly thread: TThread;
    readonly plan: Extract<SuperProjectAttachPlan, { readonly kind: "attach" }>;
  }> = [];
  for (const thread of input.superProjectThreads) {
    const plan = resolveAttachProjectToThread({
      sourceProjects: input.sourceProjects,
      thread: {
        environmentId: thread.environmentId,
        projectId: thread.projectId,
        managedProjectIds: thread.managedProjectIds,
        isSubagent: thread.lineage?.relationshipToParent === "subagent",
      },
      scratchWorkspaceRoot: input.scratchWorkspaceRootByEnv.get(thread.environmentId) ?? null,
      canOperate: input.canOperateEnv(thread.environmentId),
    });
    if (plan.kind === "attach") {
      results.push({ thread, plan });
    }
  }
  return results;
}

export function resolveNewSuperProjectPeers<
  TGroup extends {
    readonly memberProjects: ReadonlyArray<SuperProjectCandidateProject>;
  },
>(input: {
  readonly sourceProjects: ReadonlyArray<SuperProjectCandidateProject>;
  readonly candidateGroups: ReadonlyArray<TGroup>;
  readonly scratchWorkspaceRootByEnv: ReadonlyMap<EnvironmentId, string | null>;
  readonly canOperateEnv: (envId: EnvironmentId) => boolean;
}): Array<{
  readonly group: TGroup;
  readonly plan: Extract<SuperProjectMergePlan, { readonly kind: "merge" }>;
}> {
  const results: Array<{
    readonly group: TGroup;
    readonly plan: Extract<SuperProjectMergePlan, { readonly kind: "merge" }>;
  }> = [];
  for (const group of input.candidateGroups) {
    const plan = resolveProjectMergePair({
      sourceProjects: input.sourceProjects,
      targetProjects: group.memberProjects,
      scratchWorkspaceRootByEnv: input.scratchWorkspaceRootByEnv,
      canOperateEnv: input.canOperateEnv,
    });
    if (plan.kind === "merge") {
      results.push({ group, plan });
    }
  }
  return results;
}

export function planSuperProjectRemoval(input: {
  readonly primaryProjectId: ProjectId;
  readonly primaryIsScratch?: boolean;
  readonly managedProjectIds: ReadonlyArray<ProjectId>;
  readonly projectIdToRemove: ProjectId;
  readonly isKeptSuperProject: boolean;
  readonly canMovePrimary: boolean;
}): SuperProjectRemovalPlan {
  const normalizedManaged = normalizeManagedProjectIds(
    input.managedProjectIds,
    input.primaryProjectId,
  );

  if (input.projectIdToRemove === input.primaryProjectId) {
    if (input.primaryIsScratch) return { kind: "noop" };
    if (normalizedManaged.length === 0) {
      return input.isKeptSuperProject
        ? { kind: "dissolve-kept-single", remainingProjectId: input.primaryProjectId }
        : { kind: "noop" };
    }
    if (!input.canMovePrimary) {
      return { kind: "noop" };
    }
    const nextPrimaryProjectId = normalizedManaged[0]!;
    const nextManagedProjectIds = normalizedManaged.slice(1);
    if (nextManagedProjectIds.length === 0) {
      return {
        kind: "last-project-remaining",
        remainingProjectId: nextPrimaryProjectId,
        removedProjectId: input.primaryProjectId,
        removingPrimary: true,
      };
    }
    return {
      kind: "update",
      nextPrimaryProjectId,
      nextManagedProjectIds,
      movingPrimary: true,
    };
  }

  if (!normalizedManaged.includes(input.projectIdToRemove)) {
    return { kind: "noop" };
  }

  const nextManagedProjectIds = normalizedManaged.filter((id) => id !== input.projectIdToRemove);
  if (nextManagedProjectIds.length === 0 && !input.primaryIsScratch) {
    return {
      kind: "last-project-remaining",
      remainingProjectId: input.primaryProjectId,
      removedProjectId: input.projectIdToRemove,
      removingPrimary: false,
    };
  }

  return {
    kind: "update",
    nextPrimaryProjectId: input.primaryProjectId,
    nextManagedProjectIds,
    movingPrimary: false,
  };
}

function truncateTitle(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value;
  }
  if (maxLength <= 1) {
    return value.slice(0, maxLength);
  }
  return `${value.slice(0, maxLength - 1).trimEnd()}…`;
}

export function formatSuperProjectTitle(targetTitle: string, sourceTitle: string): string {
  const target = targetTitle.trim();
  const source = sourceTitle.trim();
  if (target.length === 0 && source.length === 0) {
    return "";
  }
  if (target.length === 0) {
    return truncateTitle(source, SUPER_PROJECT_TITLE_MAX_LENGTH);
  }
  if (source.length === 0) {
    return truncateTitle(target, SUPER_PROJECT_TITLE_MAX_LENGTH);
  }

  const separator = " + ";
  const combined = `${target}${separator}${source}`;
  if (combined.length <= SUPER_PROJECT_TITLE_MAX_LENGTH) {
    return combined;
  }

  const budget = SUPER_PROJECT_TITLE_MAX_LENGTH - separator.length;
  const halfBudget = Math.floor(budget / 2);
  if (target.length <= halfBudget) {
    return `${target}${separator}${truncateTitle(source, budget - target.length)}`;
  }
  if (source.length <= halfBudget) {
    return `${truncateTitle(target, budget - source.length)}${separator}${source}`;
  }
  const targetBudget = Math.ceil(budget / 2);
  const sourceBudget = budget - targetBudget;
  return `${truncateTitle(target, targetBudget)}${separator}${truncateTitle(source, sourceBudget)}`;
}
