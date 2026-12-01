import { EnvironmentId, ProjectId, ThreadId } from "@zerocode/contracts";
import type { EnvironmentProject } from "@zerocode/client-runtime/state/shell";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentServerConfigsAtom } from "../state/server";
import * as entities from "../state/entities";
import {
  canManageThreadProjects,
  canTurnThreadIntoProject,
  getMoveToProjectTargets,
  navigateAfterThreadDeletion,
} from "./useThreadActions";
import { toastManager } from "../components/ui/toast";

describe("navigateAfterThreadDeletion", () => {
  afterEach(() => vi.restoreAllMocks());

  it("reports a rejected navigation without failing the completed deletion", async () => {
    const addToast = vi.spyOn(toastManager, "add").mockReturnValue("navigation-error");

    await expect(
      navigateAfterThreadDeletion(() => Promise.reject(new Error("route unavailable"))),
    ).resolves.toBeUndefined();

    expect(addToast).toHaveBeenCalledOnce();
    expect(addToast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Thread deleted, but navigation failed",
        description: "route unavailable",
      }),
    );
  });
});

describe("ephemeral thread project action guards", () => {
  afterEach(() => vi.restoreAllMocks());

  it("blocks project promotion, moving, and managing projects while ephemeral and allows them once kept", () => {
    const environmentId = EnvironmentId.make("env-ephemeral");
    const scratchProjectId = ProjectId.make("project-scratch");
    const otherProjectId = ProjectId.make("project-alpha");
    const threadRef = { environmentId, threadId: ThreadId.make("thread-ephemeral") };
    const scratchProject: EnvironmentProject = {
      id: scratchProjectId,
      environmentId,
      title: "Scratch",
      workspaceRoot: "/scratch",
      repositoryIdentity: null,
      defaultModelSelection: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      scripts: [],
      isScratch: true,
    };
    const otherProject: EnvironmentProject = {
      id: otherProjectId,
      environmentId,
      title: "Alpha",
      workspaceRoot: "/work/alpha",
      repositoryIdentity: null,
      defaultModelSelection: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      scripts: [],
    };
    const projects = [scratchProject, otherProject];

    vi.spyOn(appAtomRegistry, "get").mockImplementation((atom) => {
      if (atom === environmentServerConfigsAtom) {
        return new Map([
          [
            environmentId,
            {
              scratchWorkspaceRoot: "/scratch",
              environment: {
                capabilities: {
                  threadProjectFromScratch: true,
                  threadMoveProject: true,
                },
              },
            },
          ],
        ]) as never;
      }
      return undefined as never;
    });
    vi.spyOn(entities, "readProject").mockReturnValue(scratchProject);

    const makeShell = (ephemeral: boolean) => ({
      id: threadRef.threadId,
      environmentId,
      projectId: scratchProjectId,
      worktreePath: "/scratch/thread-ephemeral",
      archivedAt: null,
      ephemeral,
      managedProjectIds: [otherProjectId],
      lineage: {
        rootThreadId: threadRef.threadId,
        parentThreadId: null,
        relationshipToParent: null,
      },
    });

    const readShellSpy = vi
      .spyOn(entities, "readThreadShell")
      .mockReturnValue(makeShell(true) as never);

    expect(canTurnThreadIntoProject(threadRef)).toBe(false);
    expect(getMoveToProjectTargets(threadRef, projects)).toEqual([]);
    expect(canManageThreadProjects(threadRef, projects)).toBe(false);

    readShellSpy.mockReturnValue(makeShell(false) as never);

    expect(canTurnThreadIntoProject(threadRef)).toBe(true);
    expect(getMoveToProjectTargets(threadRef, projects)).toHaveLength(1);
    expect(canManageThreadProjects(threadRef, projects)).toBe(true);
  });
});
