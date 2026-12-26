import { describe, expect, it } from "vite-plus/test";

import {
  buildThreadActionMenuItems,
  canMarkLatestRunUnread,
  type ThreadActionMenuState,
} from "./threadActionMenu.logic";

const baseState: ThreadActionMenuState = {
  canOperate: true,
  branch: null,
  projectFilter: null,
  isPinned: false,
  isSettled: false,
  autoSettleEnabled: true,
  isSnoozed: false,
  canSnoozeNow: true,
  isRegeneratingTitle: false,
  isRunning: false,
  hasCompletedRun: true,
  supports: {
    settlement: true,
    autoSettleOptOut: true,
    snooze: true,
    pinning: true,
    titleRegeneration: true,
  },
  snoozePresets: [
    { id: "hour", label: "In 1 hour", whenLabel: "3:00 PM", snoozedUntil: "2026-08-07T15:00:00Z" },
  ],
};

it.each([
  ["completed", true],
  ["failed", true],
  ["interrupted", false],
  ["cancelled", false],
])("offers Mark unread for a %s run: %s", (status, expected) => {
  expect(canMarkLatestRunUnread({ status, completedAt: "2026-08-07T15:00:00Z" })).toBe(expected);
  expect(canMarkLatestRunUnread({ status, completedAt: null })).toBe(false);
});

describe("buildThreadActionMenuItems", () => {
  it.each([false, true])(
    "disables both lifecycle directions without permission (reversed: %s)",
    (reversed) => {
      const items = buildThreadActionMenuItems({
        ...baseState,
        canOperate: false,
        isPinned: reversed,
        isSettled: reversed,
        isSnoozed: reversed,
      });
      const expected = reversed
        ? [
            "unpin",
            "unsettle",
            "unsnooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ]
        : [
            "pin",
            "settle",
            "snooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ];
      expect(items.filter((item) => item.disabled).map((item) => item.id)).toEqual(expected);
      expect(
        items.find((item) => item.id === "snooze")?.children?.every((child) => child.disabled) ??
          true,
      ).toBe(true);
    },
  );

  it("disables archive and turning into a project while the thread is running", () => {
    const items = buildThreadActionMenuItems({
      ...baseState,
      isRunning: true,
      canTurnIntoProject: true,
    });
    expect(items.find((item) => item.id === "archive")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "turn-into-project")?.disabled).toBe(true);
  });

  it.each([
    ["while the thread is running", { isRunning: true }],
    ["before any run has completed", { hasCompletedRun: false }],
  ])("omits mark unread %s", (_, overrides) => {
    const items = buildThreadActionMenuItems({ ...baseState, ...overrides });
    expect(items.map((item) => item.id)).not.toContain("mark-unread");
  });

  it("disables only rename where no inline title editor exists", () => {
    const items = buildThreadActionMenuItems({ ...baseState, canRename: false });
    expect(items.filter((item) => item.disabled).map((item) => item.id)).toEqual(["rename"]);
  });

  it("includes move-to-project submenu when targets are provided and omits it when empty", () => {
    const omitted = buildThreadActionMenuItems({ ...baseState, moveToProjectTargets: [] });
    expect(omitted.some((item) => item.id === "move-to-project")).toBe(false);

    const items = buildThreadActionMenuItems({
      ...baseState,
      moveToProjectTargets: [
        { projectId: "project-b", label: "Beta", icon: "folder" },
        {
          projectId: "scratch",
          label: "No project",
          detail: "scratch",
          icon: "message-square-dashed",
          separatorBefore: true,
        },
      ],
    });
    const moveMenu = items.find((item) => item.id === "move-to-project");
    expect(moveMenu?.disabled).toBe(false);
    expect(moveMenu?.children).toEqual([
      { id: "move-to-project:project-b", label: "Beta", icon: "folder", disabled: false },
      {
        id: "move-to-project:scratch",
        label: "No project",
        detail: "scratch",
        icon: "message-square-dashed",
        separatorBefore: true,
        disabled: false,
      },
    ]);

    const running = buildThreadActionMenuItems({
      ...baseState,
      isRunning: true,
      moveToProjectTargets: [{ projectId: "project-b", label: "Beta", icon: "folder" }],
    });
    const runningMoveMenu = running.find((item) => item.id === "move-to-project");
    expect(runningMoveMenu?.disabled).toBe(true);
    expect(runningMoveMenu?.children?.every((child) => child.disabled)).toBe(true);

    const readOnly = buildThreadActionMenuItems({
      ...baseState,
      canOperate: false,
      moveToProjectTargets: [{ projectId: "project-b", label: "Beta", icon: "folder" }],
    });
    const readOnlyMoveMenu = readOnly.find((item) => item.id === "move-to-project");
    expect(readOnlyMoveMenu?.disabled).toBe(true);
    expect(readOnlyMoveMenu?.children?.every((child) => child.disabled)).toBe(true);
  });

  it("includes manage-projects next to move-to-project when allowed and disables it without operate scope", () => {
    expect(
      buildThreadActionMenuItems({ ...baseState, canManageProjects: false }).some(
        (item) => item.id === "manage-projects",
      ),
    ).toBe(false);

    const items = buildThreadActionMenuItems({
      ...baseState,
      isRunning: true,
      moveToProjectTargets: [{ projectId: "project-b", label: "Beta", icon: "folder" }],
      canManageProjects: true,
    });
    const moveIndex = items.findIndex((item) => item.id === "move-to-project");
    const manageIndex = items.findIndex((item) => item.id === "manage-projects");
    expect(manageIndex).toBe(moveIndex + 1);
    expect(items[manageIndex]).toMatchObject({
      id: "manage-projects",
      label: "Manage projects…",
      icon: "layers",
    });
    expect(items[manageIndex]?.disabled).not.toBe(true);

    const readOnly = buildThreadActionMenuItems({
      ...baseState,
      canOperate: false,
      canManageProjects: true,
    });
    expect(readOnly.find((item) => item.id === "manage-projects")?.disabled).toBe(true);
  });

  it("shows Hide projects or Show projects on Super Project threads even for read-only clients", () => {
    const expandedItems = buildThreadActionMenuItems({
      ...baseState,
      canOperate: false,
      superProjectProjectsCollapsed: false,
    });
    expect(expandedItems.find((item) => item.id === "toggle-super-project-projects")).toMatchObject(
      {
        id: "toggle-super-project-projects",
        label: "Hide projects",
        icon: "folder-tree",
      },
    );
    expect(
      expandedItems.find((item) => item.id === "toggle-super-project-projects")?.disabled,
    ).not.toBe(true);

    const collapsedItems = buildThreadActionMenuItems({
      ...baseState,
      canOperate: false,
      superProjectProjectsCollapsed: true,
    });
    expect(
      collapsedItems.find((item) => item.id === "toggle-super-project-projects"),
    ).toMatchObject({
      id: "toggle-super-project-projects",
      label: "Show projects",
      icon: "folder-tree",
    });
  });

  it("omits all project actions on ephemeral threads and restores them once kept", () => {
    const projectState: ThreadActionMenuState = {
      ...baseState,
      projectFilter: { label: "ZeroCode", isActive: false },
      canTurnIntoProject: true,
      moveToProjectTargets: [{ projectId: "project-b", label: "Beta", icon: "folder" }],
      canManageProjects: true,
    };
    const ephemeralIds = buildThreadActionMenuItems({
      ...projectState,
      isEphemeral: true,
    }).map((item) => item.id);
    expect(ephemeralIds).toContain("keep-ephemeral");
    expect(ephemeralIds).not.toContain("project-settings");
    expect(ephemeralIds).not.toContain("filter-by-project");
    expect(ephemeralIds).not.toContain("turn-into-project");
    expect(ephemeralIds).not.toContain("move-to-project");
    expect(ephemeralIds).not.toContain("manage-projects");

    const keptIds = buildThreadActionMenuItems({
      ...projectState,
      isEphemeral: false,
    }).map((item) => item.id);
    expect(keptIds).not.toContain("keep-ephemeral");
    expect(keptIds).toContain("project-settings");
    expect(keptIds).toContain("filter-by-project");
    expect(keptIds).toContain("turn-into-project");
    expect(keptIds).toContain("move-to-project");
    expect(keptIds).toContain("manage-projects");
  });
});
