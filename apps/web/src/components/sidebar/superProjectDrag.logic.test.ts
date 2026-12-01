import { EnvironmentId, ProjectId, THREAD_MANAGED_PROJECTS_MAX } from "@zerocode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  formatSuperProjectTitle,
  planSuperProjectRemoval,
  resolveAttachableSuperProjects,
  resolveAttachProjectToThread,
  resolveNewSuperProjectPeers,
  resolveProjectMergePair,
  type SuperProjectCandidateProject,
} from "./superProjectDrag.logic";

const ENV_LOCAL = EnvironmentId.make("env-local");
const ENV_REMOTE = EnvironmentId.make("env-remote");

function makeProject(
  overrides: Omit<Partial<SuperProjectCandidateProject>, "id"> & {
    readonly id: string;
    readonly environmentId?: EnvironmentId;
  },
): SuperProjectCandidateProject {
  return {
    id: ProjectId.make(overrides.id),
    environmentId: overrides.environmentId ?? ENV_LOCAL,
    title: overrides.title ?? overrides.id,
    workspaceRoot: overrides.workspaceRoot ?? `/workspaces/${overrides.id}`,
    archivedAt: overrides.archivedAt ?? null,
    isScratch: overrides.isScratch,
    projectIcon: overrides.projectIcon ?? null,
    faviconPath: overrides.faviconPath ?? null,
  };
}

describe("resolveProjectMergePair", () => {
  it("merges two distinct active projects sharing an operable environment", () => {
    const source = makeProject({ id: "api", title: "API" });
    const target = makeProject({ id: "web", title: "Web" });

    const plan = resolveProjectMergePair({
      sourceProjects: [source],
      targetProjects: [target],
      scratchWorkspaceRootByEnv: new Map([[ENV_LOCAL, "/workspaces/_scratch"]]),
      canOperateEnv: () => true,
    });

    expect(plan).toEqual({
      kind: "merge",
      environmentId: ENV_LOCAL,
      sourceProject: source,
      targetProject: target,
    });
  });

  it("prefers an eligible non-archived, operable shared environment across grouped projects", () => {
    const sourceLocalArchived = makeProject({
      id: "api-local",
      environmentId: ENV_LOCAL,
      archivedAt: "2026-01-01T00:00:00.000Z",
    });
    const sourceRemote = makeProject({ id: "api-remote", environmentId: ENV_REMOTE });
    const targetLocal = makeProject({ id: "web-local", environmentId: ENV_LOCAL });
    const targetRemote = makeProject({ id: "web-remote", environmentId: ENV_REMOTE });

    const plan = resolveProjectMergePair({
      sourceProjects: [sourceLocalArchived, sourceRemote],
      targetProjects: [targetLocal, targetRemote],
      scratchWorkspaceRootByEnv: new Map(),
      canOperateEnv: () => true,
    });

    expect(plan).toEqual({
      kind: "merge",
      environmentId: ENV_REMOTE,
      sourceProject: sourceRemote,
      targetProject: targetRemote,
    });
  });

  it("falls back to an operable environment when another shared environment lacks permission", () => {
    const sourceLocal = makeProject({ id: "api-local", environmentId: ENV_LOCAL });
    const sourceRemote = makeProject({ id: "api-remote", environmentId: ENV_REMOTE });
    const targetLocal = makeProject({ id: "web-local", environmentId: ENV_LOCAL });
    const targetRemote = makeProject({ id: "web-remote", environmentId: ENV_REMOTE });

    const plan = resolveProjectMergePair({
      sourceProjects: [sourceLocal, sourceRemote],
      targetProjects: [targetLocal, targetRemote],
      scratchWorkspaceRootByEnv: new Map(),
      canOperateEnv: (envId) => envId === ENV_REMOTE,
    });

    expect(plan).toEqual({
      kind: "merge",
      environmentId: ENV_REMOTE,
      sourceProject: sourceRemote,
      targetProject: targetRemote,
    });
  });

  it("returns same-project when source and target share only the same project id", () => {
    const project = makeProject({ id: "web" });

    expect(
      resolveProjectMergePair({
        sourceProjects: [project],
        targetProjects: [project],
        scratchWorkspaceRootByEnv: new Map(),
        canOperateEnv: () => true,
      }),
    ).toEqual({ kind: "ineligible", reason: "same-project" });
  });

  it("returns different-environment when there is no shared environment", () => {
    const source = makeProject({ id: "api", environmentId: ENV_REMOTE });
    const target = makeProject({ id: "web", environmentId: ENV_LOCAL });

    expect(
      resolveProjectMergePair({
        sourceProjects: [source],
        targetProjects: [target],
        scratchWorkspaceRootByEnv: new Map(),
        canOperateEnv: () => true,
      }),
    ).toEqual({ kind: "ineligible", reason: "different-environment" });
  });

  it("returns scratch-project when either project is flagged scratch or matches scratchWorkspaceRoot", () => {
    const flaggedScratch = makeProject({ id: "scratch-a", isScratch: true });
    const pathScratch = makeProject({ id: "scratch-b", workspaceRoot: "/workspaces/_scratch/" });
    const regular = makeProject({ id: "web", workspaceRoot: "/workspaces/web" });

    expect(
      resolveProjectMergePair({
        sourceProjects: [flaggedScratch],
        targetProjects: [regular],
        scratchWorkspaceRootByEnv: new Map(),
        canOperateEnv: () => true,
      }),
    ).toEqual({ kind: "ineligible", reason: "scratch-project" });

    expect(
      resolveProjectMergePair({
        sourceProjects: [regular],
        targetProjects: [pathScratch],
        scratchWorkspaceRootByEnv: new Map([[ENV_LOCAL, "/workspaces/_scratch"]]),
        canOperateEnv: () => true,
      }),
    ).toEqual({ kind: "ineligible", reason: "scratch-project" });
  });

  it("returns archived-project when either project in the shared environment is archived", () => {
    const active = makeProject({ id: "api" });
    const archived = makeProject({ id: "web", archivedAt: "2026-02-01T00:00:00.000Z" });

    expect(
      resolveProjectMergePair({
        sourceProjects: [active],
        targetProjects: [archived],
        scratchWorkspaceRootByEnv: new Map(),
        canOperateEnv: () => true,
      }),
    ).toEqual({ kind: "ineligible", reason: "archived-project" });
  });

  it("returns no-permission when the shared environment is not operable", () => {
    const source = makeProject({ id: "api" });
    const target = makeProject({ id: "web" });

    expect(
      resolveProjectMergePair({
        sourceProjects: [source],
        targetProjects: [target],
        scratchWorkspaceRootByEnv: new Map(),
        canOperateEnv: () => false,
      }),
    ).toEqual({ kind: "ineligible", reason: "no-permission" });
  });

  it("reports no-permission over archived-project when another shared env had an active pair blocked by permission", () => {
    const sourceLocalArchived = makeProject({
      id: "api-local",
      environmentId: ENV_LOCAL,
      archivedAt: "2026-01-01T00:00:00.000Z",
    });
    const sourceRemote = makeProject({ id: "api-remote", environmentId: ENV_REMOTE });
    const targetLocal = makeProject({ id: "web-local", environmentId: ENV_LOCAL });
    const targetRemote = makeProject({ id: "web-remote", environmentId: ENV_REMOTE });

    expect(
      resolveProjectMergePair({
        sourceProjects: [sourceLocalArchived, sourceRemote],
        targetProjects: [targetLocal, targetRemote],
        scratchWorkspaceRootByEnv: new Map(),
        canOperateEnv: (envId) => envId === ENV_LOCAL,
      }),
    ).toEqual({ kind: "ineligible", reason: "no-permission" });
  });
});

describe("resolveAttachProjectToThread", () => {
  const primaryId = ProjectId.make("primary");
  const betaId = ProjectId.make("beta");

  it("attaches a project to a plain thread and marks createsSuperProject true", () => {
    const api = makeProject({ id: "api" });

    const plan = resolveAttachProjectToThread({
      sourceProjects: [api],
      thread: {
        environmentId: ENV_LOCAL,
        projectId: primaryId,
        managedProjectIds: [],
        isSubagent: false,
      },
      scratchWorkspaceRoot: "/workspaces/_scratch",
      canOperate: true,
    });

    expect(plan).toEqual({
      kind: "attach",
      environmentId: ENV_LOCAL,
      project: api,
      nextManagedProjectIds: [api.id],
      createsSuperProject: true,
    });
  });

  it("attaches to an existing Super Project with createsSuperProject false and normalizes existing ids", () => {
    const api = makeProject({ id: "api" });

    const plan = resolveAttachProjectToThread({
      sourceProjects: [makeProject({ id: "api-remote", environmentId: ENV_REMOTE }), api],
      thread: {
        environmentId: ENV_LOCAL,
        projectId: primaryId,
        managedProjectIds: [primaryId, betaId, betaId],
        isSubagent: false,
      },
      scratchWorkspaceRoot: null,
      canOperate: true,
    });

    expect(plan).toEqual({
      kind: "attach",
      environmentId: ENV_LOCAL,
      project: api,
      nextManagedProjectIds: [betaId, api.id],
      createsSuperProject: false,
    });
  });

  it("blocks subagent threads", () => {
    expect(
      resolveAttachProjectToThread({
        sourceProjects: [makeProject({ id: "api" })],
        thread: {
          environmentId: ENV_LOCAL,
          projectId: primaryId,
          managedProjectIds: [],
          isSubagent: true,
        },
        scratchWorkspaceRoot: null,
        canOperate: true,
      }),
    ).toEqual({ kind: "ineligible", reason: "subagent" });
  });

  it("blocks projects from a different environment", () => {
    expect(
      resolveAttachProjectToThread({
        sourceProjects: [makeProject({ id: "api", environmentId: ENV_REMOTE })],
        thread: {
          environmentId: ENV_LOCAL,
          projectId: primaryId,
          managedProjectIds: [],
          isSubagent: false,
        },
        scratchWorkspaceRoot: null,
        canOperate: true,
      }),
    ).toEqual({ kind: "ineligible", reason: "different-environment" });
  });

  it("blocks projects already attached as primary or managed", () => {
    expect(
      resolveAttachProjectToThread({
        sourceProjects: [makeProject({ id: "primary" })],
        thread: {
          environmentId: ENV_LOCAL,
          projectId: primaryId,
          managedProjectIds: [betaId],
          isSubagent: false,
        },
        scratchWorkspaceRoot: null,
        canOperate: true,
      }),
    ).toEqual({ kind: "ineligible", reason: "already-in-thread" });

    expect(
      resolveAttachProjectToThread({
        sourceProjects: [makeProject({ id: "beta" })],
        thread: {
          environmentId: ENV_LOCAL,
          projectId: primaryId,
          managedProjectIds: [betaId],
          isSubagent: false,
        },
        scratchWorkspaceRoot: null,
        canOperate: true,
      }),
    ).toEqual({ kind: "ineligible", reason: "already-in-thread" });
  });

  it("blocks scratch and archived projects", () => {
    expect(
      resolveAttachProjectToThread({
        sourceProjects: [makeProject({ id: "scratch", isScratch: true })],
        thread: {
          environmentId: ENV_LOCAL,
          projectId: primaryId,
          managedProjectIds: [],
          isSubagent: false,
        },
        scratchWorkspaceRoot: null,
        canOperate: true,
      }),
    ).toEqual({ kind: "ineligible", reason: "scratch-project" });

    expect(
      resolveAttachProjectToThread({
        sourceProjects: [makeProject({ id: "scratch-root", workspaceRoot: "/tmp/scratch" })],
        thread: {
          environmentId: ENV_LOCAL,
          projectId: primaryId,
          managedProjectIds: [],
          isSubagent: false,
        },
        scratchWorkspaceRoot: "/tmp/scratch",
        canOperate: true,
      }),
    ).toEqual({ kind: "ineligible", reason: "scratch-project" });

    expect(
      resolveAttachProjectToThread({
        sourceProjects: [makeProject({ id: "old", archivedAt: "2026-01-01T00:00:00.000Z" })],
        thread: {
          environmentId: ENV_LOCAL,
          projectId: primaryId,
          managedProjectIds: [],
          isSubagent: false,
        },
        scratchWorkspaceRoot: null,
        canOperate: true,
      }),
    ).toEqual({ kind: "ineligible", reason: "archived-project" });
  });

  it("enforces THREAD_MANAGED_PROJECTS_MAX using normalized managed project ids", () => {
    const fullManaged = Array.from({ length: THREAD_MANAGED_PROJECTS_MAX }, (_, index) =>
      ProjectId.make(`managed-${index}`),
    );
    const candidate = makeProject({ id: "overflow" });

    expect(
      resolveAttachProjectToThread({
        sourceProjects: [candidate],
        thread: {
          environmentId: ENV_LOCAL,
          projectId: primaryId,
          managedProjectIds: fullManaged,
          isSubagent: false,
        },
        scratchWorkspaceRoot: null,
        canOperate: true,
      }),
    ).toEqual({ kind: "ineligible", reason: "limit-reached" });

    // Duplicates and primary references do not consume slots after normalization.
    const unnormalizedManaged = [
      ...fullManaged.slice(0, THREAD_MANAGED_PROJECTS_MAX - 1),
      primaryId,
    ];
    const plan = resolveAttachProjectToThread({
      sourceProjects: [candidate],
      thread: {
        environmentId: ENV_LOCAL,
        projectId: primaryId,
        managedProjectIds: unnormalizedManaged,
        isSubagent: false,
      },
      scratchWorkspaceRoot: null,
      canOperate: true,
    });

    expect(plan).toEqual({
      kind: "attach",
      environmentId: ENV_LOCAL,
      project: candidate,
      nextManagedProjectIds: [
        ...fullManaged.slice(0, THREAD_MANAGED_PROJECTS_MAX - 1),
        candidate.id,
      ],
      createsSuperProject: false,
    });
  });

  it("blocks when the user cannot operate on the environment", () => {
    expect(
      resolveAttachProjectToThread({
        sourceProjects: [makeProject({ id: "api" })],
        thread: {
          environmentId: ENV_LOCAL,
          projectId: primaryId,
          managedProjectIds: [],
          isSubagent: false,
        },
        scratchWorkspaceRoot: null,
        canOperate: false,
      }),
    ).toEqual({ kind: "ineligible", reason: "no-permission" });
  });
});

describe("planSuperProjectRemoval", () => {
  const alpha = ProjectId.make("alpha");
  const beta = ProjectId.make("beta");
  const gamma = ProjectId.make("gamma");
  const outsider = ProjectId.make("outsider");

  it("updates a 3-project Super Project when removing a managed project", () => {
    expect(
      planSuperProjectRemoval({
        primaryProjectId: alpha,
        managedProjectIds: [beta, gamma],
        projectIdToRemove: beta,
        isKeptSuperProject: false,
        canMovePrimary: false,
      }),
    ).toEqual({
      kind: "update",
      nextPrimaryProjectId: alpha,
      nextManagedProjectIds: [gamma],
      movingPrimary: false,
    });
  });

  it("promotes the first managed project when removing primary from a 3-project Super Project", () => {
    expect(
      planSuperProjectRemoval({
        primaryProjectId: alpha,
        managedProjectIds: [alpha, beta, beta, gamma],
        projectIdToRemove: alpha,
        isKeptSuperProject: false,
        canMovePrimary: true,
      }),
    ).toEqual({
      kind: "update",
      nextPrimaryProjectId: beta,
      nextManagedProjectIds: [gamma],
      movingPrimary: true,
    });
  });

  it("returns last-project-remaining when bringing a 2-project Super Project down to 1 via managed removal", () => {
    expect(
      planSuperProjectRemoval({
        primaryProjectId: alpha,
        managedProjectIds: [beta],
        projectIdToRemove: beta,
        isKeptSuperProject: false,
        canMovePrimary: false,
      }),
    ).toEqual({
      kind: "last-project-remaining",
      remainingProjectId: alpha,
      removedProjectId: beta,
      removingPrimary: false,
    });
  });

  it("returns last-project-remaining when bringing a 2-project Super Project down to 1 via primary removal", () => {
    expect(
      planSuperProjectRemoval({
        primaryProjectId: alpha,
        managedProjectIds: [beta],
        projectIdToRemove: alpha,
        isKeptSuperProject: false,
        canMovePrimary: true,
      }),
    ).toEqual({
      kind: "last-project-remaining",
      remainingProjectId: beta,
      removedProjectId: alpha,
      removingPrimary: true,
    });
  });

  it("blocks removing primary when canMovePrimary is false and managed projects remain", () => {
    expect(
      planSuperProjectRemoval({
        primaryProjectId: alpha,
        managedProjectIds: [beta, gamma],
        projectIdToRemove: alpha,
        isKeptSuperProject: false,
        canMovePrimary: false,
      }),
    ).toEqual({ kind: "noop" });

    expect(
      planSuperProjectRemoval({
        primaryProjectId: alpha,
        managedProjectIds: [beta],
        projectIdToRemove: alpha,
        isKeptSuperProject: false,
        canMovePrimary: false,
      }),
    ).toEqual({ kind: "noop" });
  });

  it("dissolves a kept 1-project Super Project when its final project is removed", () => {
    expect(
      planSuperProjectRemoval({
        primaryProjectId: alpha,
        managedProjectIds: [],
        projectIdToRemove: alpha,
        isKeptSuperProject: true,
        canMovePrimary: false,
      }),
    ).toEqual({
      kind: "dissolve-kept-single",
      remainingProjectId: alpha,
    });
  });

  it("returns noop for non-kept single-project threads and projects not in the thread", () => {
    expect(
      planSuperProjectRemoval({
        primaryProjectId: alpha,
        managedProjectIds: [],
        projectIdToRemove: alpha,
        isKeptSuperProject: false,
        canMovePrimary: true,
      }),
    ).toEqual({ kind: "noop" });

    expect(
      planSuperProjectRemoval({
        primaryProjectId: alpha,
        managedProjectIds: [beta],
        projectIdToRemove: outsider,
        isKeptSuperProject: false,
        canMovePrimary: true,
      }),
    ).toEqual({ kind: "noop" });
  });
});

describe("formatSuperProjectTitle", () => {
  it("trims and joins both titles with a plus separator", () => {
    expect(formatSuperProjectTitle("  ZeroCode  ", "  Docs  ")).toBe("ZeroCode + Docs");
  });

  it("falls back cleanly when either or both titles are blank", () => {
    expect(formatSuperProjectTitle("  ", "API")).toBe("API");
    expect(formatSuperProjectTitle("Web", "   ")).toBe("Web");
    expect(formatSuperProjectTitle("   ", "")).toBe("");
  });

  it("caps long titles at 120 characters while preserving both sides when possible", () => {
    const longTarget = "a".repeat(90);
    const longSource = "b".repeat(90);
    const bothLong = formatSuperProjectTitle(longTarget, longSource);
    expect(bothLong.length).toBeLessThanOrEqual(120);
    expect(bothLong).toContain(" + ");
    expect(bothLong.startsWith("aaa")).toBe(true);
    expect(bothLong.endsWith("…")).toBe(true);

    const shortTargetLongSource = formatSuperProjectTitle("Web", "x".repeat(150));
    expect(shortTargetLongSource.length).toBeLessThanOrEqual(120);
    expect(shortTargetLongSource.startsWith("Web + xxx")).toBe(true);
    expect(shortTargetLongSource.endsWith("…")).toBe(true);

    const longTargetShortSource = formatSuperProjectTitle("y".repeat(150), "API");
    expect(longTargetShortSource.length).toBeLessThanOrEqual(120);
    expect(longTargetShortSource.endsWith("… + API")).toBe(true);

    const singleLong = formatSuperProjectTitle("", "z".repeat(150));
    expect(singleLong.length).toBeLessThanOrEqual(120);
    expect(singleLong.endsWith("…")).toBe(true);
  });
});

describe("resolveAttachableSuperProjects and resolveNewSuperProjectPeers", () => {
  it("lists only eligible same-environment Super Projects not already containing the project", () => {
    const alpha = makeProject({ id: "alpha", title: "Alpha" });
    const beta = makeProject({ id: "beta", title: "Beta" });
    const gamma = makeProject({ id: "gamma", title: "Gamma" });
    const remoteAlpha = makeProject({ id: "remote-alpha", environmentId: ENV_REMOTE });
    const scratch = makeProject({ id: "scratch", isScratch: true });

    const eligibleSuper = {
      id: "super-1",
      environmentId: ENV_LOCAL,
      projectId: alpha.id,
      managedProjectIds: [beta.id],
    };
    const alreadyMemberSuper = {
      id: "super-2",
      environmentId: ENV_LOCAL,
      projectId: alpha.id,
      managedProjectIds: [gamma.id],
    };
    const remoteSuper = {
      id: "super-remote",
      environmentId: ENV_REMOTE,
      projectId: remoteAlpha.id,
      managedProjectIds: [],
    };
    const subagentSuper = {
      id: "super-subagent",
      environmentId: ENV_LOCAL,
      projectId: alpha.id,
      managedProjectIds: [beta.id],
      lineage: { relationshipToParent: "subagent" as const },
    };

    const matches = resolveAttachableSuperProjects({
      sourceProjects: [gamma],
      superProjectThreads: [eligibleSuper, alreadyMemberSuper, remoteSuper, subagentSuper],
      scratchWorkspaceRootByEnv: new Map([[ENV_LOCAL, "/workspaces/_scratch"]]),
      canOperateEnv: () => true,
    });

    expect(matches.map((entry) => entry.thread.id)).toEqual(["super-1"]);
    expect(matches[0]?.plan.nextManagedProjectIds).toEqual([beta.id, gamma.id]);

    expect(
      resolveAttachableSuperProjects({
        sourceProjects: [scratch],
        superProjectThreads: [eligibleSuper],
        scratchWorkspaceRootByEnv: new Map(),
        canOperateEnv: () => true,
      }),
    ).toEqual([]);
  });

  it("lists eligible peer groups in the same operable environment for creating a new Super Project", () => {
    const alpha = makeProject({ id: "alpha", title: "Alpha" });
    const beta = makeProject({ id: "beta", title: "Beta" });
    const archived = makeProject({ id: "archived", archivedAt: "2026-01-01T00:00:00.000Z" });
    const remote = makeProject({ id: "remote", environmentId: ENV_REMOTE });

    const peers = resolveNewSuperProjectPeers({
      sourceProjects: [alpha],
      candidateGroups: [
        { key: "alpha", memberProjects: [alpha] },
        { key: "beta", memberProjects: [beta] },
        { key: "archived", memberProjects: [archived] },
        { key: "remote", memberProjects: [remote] },
      ],
      scratchWorkspaceRootByEnv: new Map(),
      canOperateEnv: () => true,
    });

    expect(peers.map((entry) => entry.group.key)).toEqual(["beta"]);
    expect(peers[0]?.plan).toEqual({
      kind: "merge",
      environmentId: ENV_LOCAL,
      sourceProject: alpha,
      targetProject: beta,
    });
  });
});
