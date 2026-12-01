import "~/index.css";
import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef, scopeThreadRef } from "@zerocode/client-runtime/environment";
import type { EnvironmentProject } from "@zerocode/client-runtime/state/shell";
import { EnvironmentId, ProjectId, ThreadId } from "@zerocode/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@zerocode/contracts/settings";
import type * as Context from "effect/Context";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import {
  clearTrackedSessionEphemeralThreads,
  isTrackedSessionEphemeralThread,
} from "~/lib/ephemeralThreads";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readThreadShell } from "~/state/entities";
import { environmentShell } from "~/state/shell";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { act, render } from "../../test/render";

const SCRATCH_PROJECT_ID = ProjectId.make("project-scratch");
const EPHEMERAL_SERVER_THREAD_ID = ThreadId.make("thread-ephemeral-direct");
const scratchProject: EnvironmentProject = {
  id: SCRATCH_PROJECT_ID,
  environmentId: ENVIRONMENT_ID,
  title: "Scratch",
  workspaceRoot: "/workspace/scratch",
  repositoryIdentity: null,
  defaultModelSelection: null,
  createdAt: "2026-03-17T19:12:28.000Z",
  updatedAt: "2026-03-17T19:12:28.000Z",
  scripts: [],
  isScratch: true,
};

const scratchMocks = vi.hoisted(() => ({
  scratchEnvironmentId: null as EnvironmentId | null,
  openScratchProject: vi.fn<() => Promise<EnvironmentProject | null>>(async () => null),
  markDirectServerThreadEphemeral: false,
  deleteRpcCalls: [] as Array<unknown>,
}));

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

vi.mock(import("~/state/entities"), async (importOriginal) => {
  const actual = await importOriginal();
  const withEphemeral = <T extends { id?: ThreadId } | null>(shell: T): T =>
    scratchMocks.markDirectServerThreadEphemeral && shell?.id === EPHEMERAL_SERVER_THREAD_ID
      ? ({ ...shell, ephemeral: true } as T)
      : shell;
  return {
    ...actual,
    useQuietThreadShell: (ref) => withEphemeral(actual.useQuietThreadShell(ref)),
    readThreadShell: (ref) => withEphemeral(actual.readThreadShell(ref)),
  };
});

vi.mock(import("@zerocode/client-runtime/state/runtime"), async (importOriginal) => {
  const actual = await importOriginal();
  const runAtomCommand: typeof actual.runAtomCommand = (
    registry,
    command,
    input,
    options,
    reporter,
  ) => {
    if (
      scratchMocks.markDirectServerThreadEphemeral &&
      command.label.includes("delete") &&
      typeof input === "object" &&
      input !== null &&
      "input" in input &&
      typeof (input as { input?: { threadId?: string } }).input?.threadId === "string" &&
      (input as { input?: { threadId?: string } }).input?.threadId === EPHEMERAL_SERVER_THREAD_ID
    ) {
      scratchMocks.deleteRpcCalls.push(input);
      return Promise.resolve({ _tag: "Success", value: undefined } as never);
    }
    return actual.runAtomCommand(registry, command, input, options, reporter);
  };
  return {
    ...actual,
    runAtomCommand,
  };
});

vi.mock(import("~/hooks/useScratchProject"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    useScratchProject: () => {
      const real = actual.useScratchProject();
      return {
        ...real,
        scratchEnvironmentId: () => scratchMocks.scratchEnvironmentId,
        openScratchProject: () => scratchMocks.openScratchProject(),
      };
    },
  };
});

function resetDraftStore() {
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
    stickyModelSelectionByProvider: {},
    stickyActiveProvider: null,
  });
}

function setup(): Disposable {
  return {
    [Symbol.dispose]: () => {
      scratchMocks.scratchEnvironmentId = null;
      scratchMocks.openScratchProject.mockReset().mockResolvedValue(null);
      scratchMocks.markDirectServerThreadEphemeral = false;
      scratchMocks.deleteRpcCalls = [];
      clearTrackedSessionEphemeralThreads();
      resetDraftStore();
    },
  };
}

describe("index landing and ephemeral draft lifecycle", () => {
  it("defaults / landing to a No project scratch draft when scratch is available, and falls back to most recent project otherwise", async () => {
    using _cleanup = setup();
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });

    // Scratch available: / lands on the scratch project even though a regular project exists.
    {
      scratchMocks.scratchEnvironmentId = ENVIRONMENT_ID;
      scratchMocks.openScratchProject.mockResolvedValue(scratchProject);
      using _environment = installFakeEnvironment([], {
        extraProjects: [{ id: SCRATCH_PROJECT_ID, title: "Scratch" }],
      });
      const router = getRouter(createMemoryHistory({ initialEntries: ["/"] }));
      await router.load();
      await using _app = await render(<AppRoot router={router} />, { router: false });

      await vi.waitFor(
        () => {
          expect(router.state.location.pathname).toMatch(/^\/draft\//);
          const draftId = DraftId.make(router.state.location.pathname.slice("/draft/".length));
          const session = useComposerDraftStore.getState().getDraftSession(draftId);
          expect(session?.projectId).toBe(SCRATCH_PROJECT_ID);
        },
        { timeout: 5_000 },
      );
    }

    resetDraftStore();

    // Scratch unavailable: / falls back to the most recent regular project.
    {
      scratchMocks.scratchEnvironmentId = null;
      using _environment = installFakeEnvironment([]);
      const router = getRouter(createMemoryHistory({ initialEntries: ["/"] }));
      await router.load();
      await using _app = await render(<AppRoot router={router} />, { router: false });

      await vi.waitFor(
        () => {
          expect(router.state.location.pathname).toMatch(/^\/draft\//);
          const draftId = DraftId.make(router.state.location.pathname.slice("/draft/".length));
          const session = useComposerDraftStore.getState().getDraftSession(draftId);
          expect(session?.projectId).toBe(PROJECT_ID);
        },
        { timeout: 5_000 },
      );
    }
  });

  it("keeps an unsent ephemeral draft alive across environment switches and discards it when leaving to another draft", async () => {
    using _cleanup = setup();
    using _environment = installFakeEnvironment([]);
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });

    const ephemeralDraftId = DraftId.make("draft-ephemeral-env-switch");
    const otherDraftId = DraftId.make("draft-other-regular");
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), ephemeralDraftId, {
      ephemeral: true,
    });
    store.setPrompt(ephemeralDraftId, "keep across environment switch");
    store.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), otherDraftId);

    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/draft/${ephemeralDraftId}`] }),
    );
    await router.load();
    await using _app = await render(<AppRoot router={router} />, { router: false });

    await expect
      .element(page.getByRole("heading", { level: 1, name: "What should we work on?" }))
      .toBeVisible();

    // Changing the environmentId on the same unsent draft must NOT discard it.
    const remoteEnv = EnvironmentId.make("environment-remote");
    await act(() => {
      useComposerDraftStore
        .getState()
        .setLogicalProjectDraftThreadId(
          `${remoteEnv}:${PROJECT_ID}`,
          scopeProjectRef(remoteEnv, PROJECT_ID),
          ephemeralDraftId,
        );
    });
    expect(useComposerDraftStore.getState().getDraftSession(ephemeralDraftId)).not.toBeNull();
    expect(useComposerDraftStore.getState().getComposerDraft(ephemeralDraftId)?.prompt).toBe(
      "keep across environment switch",
    );

    // Leaving to another draft discards the unsent ephemeral draft.
    await act(() => router.navigate({ to: "/draft/$draftId", params: { draftId: otherDraftId } }));
    await vi.waitFor(() => {
      expect(useComposerDraftStore.getState().getDraftSession(ephemeralDraftId)).toBeNull();
    });
  });

  it("switches a real-project draft to scratch in local mode and hides all project UI when toggling ephemeral ON", async () => {
    using _cleanup = setup();
    scratchMocks.scratchEnvironmentId = ENVIRONMENT_ID;
    scratchMocks.openScratchProject.mockResolvedValue(scratchProject);
    using _environment = installFakeEnvironment([], {
      extraProjects: [{ id: SCRATCH_PROJECT_ID, title: "Scratch" }],
    });
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });

    const draftId = DraftId.make("draft-real-to-ephemeral");
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      envMode: "worktree",
      branch: "feature/test",
    });
    store.setPrompt(draftId, "secret ephemeral draft");

    const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
    await router.load();
    await using _app = await render(<AppRoot router={router} />, { router: false });

    await expect.element(page.getByTestId("composer-ephemeral-toggle")).toBeVisible();
    await userEvent.click(page.getByTestId("composer-ephemeral-toggle"));

    await vi.waitFor(() => {
      const session = useComposerDraftStore.getState().getDraftSession(draftId);
      expect(session?.ephemeral).toBe(true);
      expect(session?.projectId).toBe(SCRATCH_PROJECT_ID);
      expect(session?.envMode).toBe("local");
      expect(session?.branch).toBeNull();
      expect(session?.worktreePath).toBeNull();
    });

    expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.prompt).toBe(
      "secret ephemeral draft",
    );
    await expect
      .element(page.getByRole("heading", { level: 1, name: "What should we work on?" }))
      .toBeVisible();
    expect(document.querySelector("[data-draft-project-trigger]")).toBeNull();
    await expect.element(page.getByTestId("chat-header-ephemeral-badge")).toBeVisible();
  });

  it("reactively tracks a directly opened ephemeral server thread and deletes it after confirming leave", async () => {
    using _cleanup = setup();
    scratchMocks.markDirectServerThreadEphemeral = true;
    const otherThread = threadWithHistory("thread-other-regular", 1);
    const ephemeralThread = threadWithHistory(EPHEMERAL_SERVER_THREAD_ID, 1);
    using _environment = installFakeEnvironment([ephemeralThread, otherThread]);
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });

    const ephemeralRef = scopeThreadRef(ENVIRONMENT_ID, EPHEMERAL_SERVER_THREAD_ID);
    appAtomRegistry.refresh(environmentShell.stateAtom(ENVIRONMENT_ID));
    const router = getRouter(
      createMemoryHistory({
        initialEntries: [`/${ENVIRONMENT_ID}/${EPHEMERAL_SERVER_THREAD_ID}`],
      }),
    );
    await router.load();
    await using _app = await render(<AppRoot router={router} />, { router: false });

    // Even when opened directly by URL (without going through composer send),
    // ChatRouteLayout subscribes reactively and tracks the ephemeral thread for pagehide.
    await vi.waitFor(
      () => {
        expect({
          tracked: isTrackedSessionEphemeralThread(ephemeralRef),
          ephemeral: readThreadShell(ephemeralRef)?.ephemeral ?? null,
          path: router.state.location.pathname,
        }).toEqual({
          tracked: true,
          ephemeral: true,
          path: `/${ENVIRONMENT_ID}/${EPHEMERAL_SERVER_THREAD_ID}`,
        });
      },
      { timeout: 5_000 },
    );

    // Navigating away prompts for confirmation, and confirming deletes the thread.
    const navigation = router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: otherThread.id },
    });
    const leaveButton = page.getByRole("button", { name: "Leave chat" });
    await expect.element(leaveButton).toBeVisible();
    await userEvent.click(leaveButton);
    await navigation;

    await vi.waitFor(
      () => {
        expect(scratchMocks.deleteRpcCalls).toEqual([
          { environmentId: ENVIRONMENT_ID, input: { threadId: EPHEMERAL_SERVER_THREAD_ID } },
        ]);
        expect(isTrackedSessionEphemeralThread(ephemeralRef)).toBe(false);
      },
      { timeout: 5_000 },
    );
  });
});
