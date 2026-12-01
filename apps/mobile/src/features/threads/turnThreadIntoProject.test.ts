import { EnvironmentId, ProjectId, ThreadId } from "@zerocode/contracts";
import { Atom } from "effect/reactivity";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { makeThreadShellFixture } from "../../test-fixtures";

const mocks = vi.hoisted(() => ({
  serverConfigs: new Map<
    EnvironmentId,
    {
      readonly environment: {
        readonly capabilities: { readonly threadProjectFromScratch?: boolean };
      };
    }
  >(),
  projects: new Map<string, { readonly isScratch?: boolean }>(),
}));

vi.mock("expo-haptics", () => ({
  impactAsync: vi.fn(),
  ImpactFeedbackStyle: { Light: "light" },
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../state/server", () => ({
  environmentServerConfigsAtom: Atom.make(() => mocks.serverConfigs),
}));
vi.mock("../../state/projects", () => ({
  environmentProjects: {
    projectAtom: (input: {
      readonly environmentId: EnvironmentId;
      readonly projectId: ProjectId;
    }) => Atom.make(mocks.projects.get(`${input.environmentId}:${input.projectId}`) ?? null),
  },
  projectEnvironment: { createFromThread: {} },
}));
vi.mock("../../state/session", () => ({
  readEnvironmentScope: () => true,
}));

import { canTurnThreadIntoProject } from "./turnThreadIntoProject";

const ENV_ID = EnvironmentId.make("env-1");
const PROJECT_ID = ProjectId.make("scratch-1");
const THREAD_ID = ThreadId.make("thread-1");

describe("canTurnThreadIntoProject", () => {
  afterEach(() => {
    mocks.serverConfigs.clear();
    mocks.projects.clear();
  });

  it("returns false for ephemeral threads even on a scratch project with a worktree", () => {
    mocks.serverConfigs.set(ENV_ID, {
      environment: { capabilities: { threadProjectFromScratch: true } },
    });
    mocks.projects.set(`${ENV_ID}:${PROJECT_ID}`, { isScratch: true });

    const regularScratchThread = makeThreadShellFixture({
      environmentId: ENV_ID,
      projectId: PROJECT_ID,
      id: THREAD_ID,
      worktreePath: "/scratch/thread-1",
    });
    const ephemeralScratchThread = makeThreadShellFixture({
      environmentId: ENV_ID,
      projectId: PROJECT_ID,
      id: THREAD_ID,
      worktreePath: "/scratch/thread-1",
      ephemeral: true,
    });

    expect(canTurnThreadIntoProject(regularScratchThread)).toBe(true);
    expect(canTurnThreadIntoProject(ephemeralScratchThread)).toBe(false);
  });
});
