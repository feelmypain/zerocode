import type { EnvironmentProject } from "@zerocode/client-runtime/state/shell";
import {
  EnvironmentId,
  IsoDateTime,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@zerocode/contracts";
import { act, type MouseEvent, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { scopedProjectKey } from "../../lib/scopedEntities";
import { makeThreadShellFixture } from "../../test-fixtures";

vi.mock("expo-crypto", () => ({
  randomUUID: () => "uuid-1",
  getRandomBytes: () => new Uint8Array(4),
}));
vi.mock("expo-haptics", () => ({
  selectionAsync: vi.fn(),
  impactAsync: vi.fn(),
  ImpactFeedbackStyle: { Light: "light" },
}));
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  View: ({ children }: { readonly children?: ReactNode }) => <div>{children}</div>,
  Text: ({ children }: { readonly children?: ReactNode }) => <span>{children}</span>,
  useWindowDimensions: () => ({ width: 390, height: 844, fontScale: 1 }),
  Pressable: ({
    children,
    onPress,
    accessibilityLabel,
  }: {
    readonly children?: ReactNode;
    readonly onPress?: (event: MouseEvent<HTMLButtonElement>) => void;
    readonly accessibilityLabel?: string;
  }) => (
    <button type="button" aria-label={accessibilityLabel} onClick={(event) => onPress?.(event)}>
      {children}
    </button>
  ),
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: () => new Set(),
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ navigate: vi.fn() }),
}));
vi.mock("../../components/ui/RowPressable", () => ({
  RowPressable: ({
    children,
    onPress,
    accessibilityLabel,
  }: {
    readonly children?: ReactNode;
    readonly onPress?: () => void;
    readonly accessibilityLabel?: string;
  }) => (
    <div role="button" aria-label={accessibilityLabel} onClick={() => onPress?.()}>
      {children}
    </div>
  ),
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { readonly children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../components/ui/Menu", () => ({
  Menu: ({ children }: { readonly children?: ReactNode }) => <>{children}</>,
}));
vi.mock("../../components/EnvironmentMachineSymbol", () => ({
  EnvironmentMachineSymbol: () => null,
}));
vi.mock("../../components/ProjectFavicon", () => ({ ProjectFavicon: () => null }));
vi.mock("../../components/ProviderIcon", () => ({
  ProviderIcon: () => null,
  ProviderInstanceIcon: () => null,
  providerInstanceNameLabel: () => null,
}));
vi.mock("../../lib/clock", () => ({ useNowAfter: () => Date.parse("2026-01-01T00:00:00.000Z") }));
vi.mock("../../lib/copyTextWithHaptic", () => ({ copyTextWithHaptic: vi.fn() }));
vi.mock("../../lib/copyThreadReference", () => ({
  copyThreadReference: vi.fn().mockResolvedValue(true),
}));
vi.mock("../../lib/useUniwindTheme", () => ({ useUniwindTheme: () => "dark" }));
vi.mock("../../state/session", () => ({
  useEnvironmentScope: () => true,
  useEnvironmentScopeDenied: () => false,
}));
vi.mock("../../state/queries", () => ({
  useBranches: () => ({ data: null }),
}));
vi.mock("../../state/thread-order", () => ({
  threadArrangementOpenAtom: {},
}));
vi.mock("./ThreadManagedProjectsSheet", () => ({
  canThreadManageProjects: (thread: {
    readonly lineage: { readonly relationshipToParent: string | null };
    readonly ephemeral?: boolean;
  }) => thread.lineage.relationshipToParent !== "subagent" && thread.ephemeral !== true,
}));
vi.mock("../../state/threads", () => ({
  threadEnvironment: {
    pendingSyncAtom: () => ({}),
    visit: {},
    markUnread: {},
  },
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../../state/use-thread-pr", () => ({ useThreadPr: () => null }));
vi.mock("../home/swipe-row-activation", () => ({ useSwipeRowDormant: () => false }));
vi.mock("../home/thread-swipe-actions", () => ({
  ThreadSwipeable: ({ children }: { readonly children: (close: () => void) => ReactNode }) => (
    <>{children(() => {})}</>
  ),
}));
vi.mock("../settings/appearance/useScaledTextRole", () => ({
  useScaledTextRole: () => ({ fontSize: 15, lineHeight: 20 }),
}));
vi.mock("./CustomSnoozeSheet", () => ({ CustomSnoozeSheet: () => null }));
vi.mock("./queued-message-icon", () => ({ QueuedMessageIcon: () => null }));
vi.mock("./thread-search-match", () => ({ ThreadSearchMatchExcerpt: () => null }));
vi.mock("./turnThreadIntoProject", () => ({
  canTurnThreadIntoProject: () => false,
  turnThreadIntoProject: vi.fn(),
}));
vi.mock("./use-new-task-project-defaults", () => ({
  useNewTaskProjectDefaults: () => ({
    defaultWorkspaceMode: "local",
    defaultWorkspaceModeSettled: true,
    isScratch: false,
  }),
}));
vi.mock("./use-visible-second-clock", () => ({ useVisibleSecondClock: () => 0 }));
vi.mock("./useCanShareWithGuest", () => ({ useCanShareWithGuest: () => false }));

import { ThreadListV2Row } from "./thread-list-v2-items";

const ENV_ID = EnvironmentId.make("env-1");
const PRIMARY_ID = ProjectId.make("proj-primary");
const CHILD_API_ID = ProjectId.make("proj-api");
const CHILD_WEB_ID = ProjectId.make("proj-web");
const THREAD_ID = ThreadId.make("thread-super-1");
const NOW = IsoDateTime.make("2026-01-01T00:00:00.000Z");

function makeProject(id: ProjectId, title: string): EnvironmentProject {
  return {
    environmentId: ENV_ID,
    id,
    title,
    workspaceRoot: `/workspace/${id}`,
    defaultModelSelection: null,
    scripts: [],
    createdAt: NOW,
    updatedAt: NOW,
  };
}

describe("ThreadListV2Row managed project chips", () => {
  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it("filters by the tapped child project without opening the parent Super Project row", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const primary = makeProject(PRIMARY_ID, "Platform");
    const childApi = makeProject(CHILD_API_ID, "API");
    const childWeb = makeProject(CHILD_WEB_ID, "Web");
    const projectByKey = new Map<string, EnvironmentProject>([
      [scopedProjectKey(ENV_ID, PRIMARY_ID), primary],
      [scopedProjectKey(ENV_ID, CHILD_API_ID), childApi],
      [scopedProjectKey(ENV_ID, CHILD_WEB_ID), childWeb],
    ]);
    const thread = makeThreadShellFixture({
      environmentId: ENV_ID,
      projectId: PRIMARY_ID,
      id: THREAD_ID,
      title: "Coordinate release",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      managedProjectIds: [CHILD_API_ID, CHILD_WEB_ID],
    });
    const onSelectThread = vi.fn();
    const onSelectManagedProject = vi.fn();

    const container = document.createElement("div");
    const root = createRoot(container);
    using _cleanup = {
      [Symbol.dispose]() {
        act(() => root.unmount());
      },
    };

    act(() => {
      root.render(
        <ThreadListV2Row
          thread={thread}
          variant="card"
          wokeAt={null}
          timeLabel="1m"
          snoozePresetMinute=""
          project={primary}
          projectByKey={projectByKey}
          providers={[]}
          providerInstance={null}
          environmentLabel={null}
          onSelectThread={onSelectThread}
          onSelectManagedProject={onSelectManagedProject}
          onOpenThreadPullRequests={vi.fn()}
          onDeleteThread={vi.fn()}
          onNewThreadOnBranch={vi.fn()}
          onRenameThread={vi.fn()}
          onRegenerateThreadTitle={vi.fn()}
          onSettleThread={vi.fn().mockResolvedValue(true)}
          onSnoozeThread={vi.fn()}
          onUnsnoozeThread={vi.fn()}
          onUnsettleThread={vi.fn()}
          onArchiveThread={vi.fn()}
          onPinThread={vi.fn()}
          onUnpinThread={vi.fn()}
          onSetThreadAutoSettle={vi.fn()}
          settlementSupported
          snoozeSupported
          snoozePresets={undefined}
          pinningSupported
          autoSettleOptOutSupported={false}
          titleRegenerationSupported={false}
          onSwipeableWillOpen={vi.fn()}
          onSwipeableClose={vi.fn()}
        />,
      );
    });

    const apiChip = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Filter threads by API"]',
    );
    expect(apiChip).not.toBeNull();

    // Tapping a child project chip selects that child project and stops row propagation.
    act(() => {
      apiChip!.click();
    });
    expect(onSelectManagedProject).toHaveBeenCalledTimes(1);
    expect(onSelectManagedProject).toHaveBeenCalledWith(childApi);
    expect(onSelectThread).not.toHaveBeenCalled();

    // Tapping the Super Project row itself still opens the Super Project thread.
    const row = container.querySelector<HTMLElement>('[role="button"]');
    expect(row).not.toBeNull();
    act(() => {
      row!.click();
    });
    expect(onSelectThread).toHaveBeenCalledTimes(1);
    expect(onSelectThread).toHaveBeenCalledWith(thread);
  });
});
