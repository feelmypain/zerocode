import {
  AuthOrchestrationOperateScope,
  EnvironmentId,
  ProjectId,
  type EditorId,
} from "@zerocode/contracts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@zerocode/shared/keybindings";
import { Cause } from "effect";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render as renderUi } from "../../../test/render";
import type { RemoteOpenState } from "../../remoteOpen";

const state = vi.hoisted(() => ({
  allowed: new Set<string>(),
  remote: { mode: "local-exec" } as RemoteOpenState,
  clientEditors: ["vscode"] as readonly EditorId[],
  run: vi.fn(),
  openUrl: vi.fn(),
  setPreferred: vi.fn(),
  markHintSeen: vi.fn(),
  listeners: new Set<() => void>(),
}));

vi.mock(import("../../state/session"), async (importOriginal) => {
  const { useSyncExternalStore } = await import("react");
  const readEnvironmentScope = (environmentId: string, scope: string) =>
    scope === AuthOrchestrationOperateScope && state.allowed.has(environmentId);
  return {
    ...(await importOriginal()),
    readEnvironmentScope: readEnvironmentScope as never,
    useEnvironmentScope: ((environmentId: string, scope: string) =>
      useSyncExternalStore(
        (listener) => {
          state.listeners.add(listener);
          return () => state.listeners.delete(listener);
        },
        () => readEnvironmentScope(environmentId, scope),
      )) as never,
  };
});
vi.mock(import("../../state/use-atom-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomCommand: (() => state.run) as never,
}));
vi.mock(import("../../state/environments"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironment: (() => ({ label: "Test host" })) as never,
}));
vi.mock(import("../../editorPreferences"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    usePreferredEditor: (available: readonly EditorId[]) => {
      const [preferred, setPreferred] = actual.usePreferredEditor(available);
      const recordPreferred: typeof setPreferred = (editor) => {
        state.setPreferred(editor);
        setPreferred(editor);
      };
      return [preferred, recordPreferred] as const;
    },
  };
});
vi.mock(import("../../remoteOpen"), async (importOriginal) => ({
  ...(await importOriginal()),
  useRemoteOpenState: () => state.remote,
  useRemoteCapableEditors: () => state.clientEditors,
  useRemoteOpenHint: () => [false, state.markHintSeen] as const,
  openRemoteEditorUrl: state.openUrl,
}));

import { OpenInPicker, type OpenInProjectTarget } from "./OpenInPicker";
import type { FileManagerAction } from "./OpenInPicker.logic";
import {
  OPEN_FAVORITE_EDITOR_ATTRIBUTE,
  registerOpenFavoriteEditorCommand,
  useOpenFavoriteEditorShortcut,
} from "./OpenInPickerShortcut";

const primary = EnvironmentId.make("primary");
const selected = EnvironmentId.make("selected");
const editors: readonly EditorId[] = ["vscode"];

async function setup() {
  state.allowed.clear();
  state.remote = { mode: "local-exec" };
  state.clientEditors = editors;
  state.run.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.openUrl.mockReset().mockResolvedValue(true);
  state.setPreferred.mockReset();
  state.markHintSeen.mockReset();
  state.listeners.clear();
  window.localStorage.clear();

  await using stack = new AsyncDisposableStack();
  const _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux");
  stack.use(_platform);
  const _storage = {
    [Symbol.dispose]: () => {
      window.localStorage.clear();
      for (const region of document.querySelectorAll('body > [aria-live="polite"]')) {
        region.textContent = "";
      }
    },
  };
  stack.use(_storage);
  // The app registers this command at startup (appInit).
  const _openFavorite = { [Symbol.dispose]: registerOpenFavoriteEditorCommand() };
  stack.use(_openFavorite);
  const screen = stack.use(await renderUi(null));
  async function renderPicker(
    availableEditors: readonly EditorId[] = editors,
    panel = false,
    {
      openInCwd = "/work/project",
      fileManagerAction = "open" as FileManagerAction,
      primaryProjectName,
      secondaryProjectTargets,
      presentation = "toolbar" as "toolbar" | "menu" | "icon-menu",
      targetLabel,
    }: {
      openInCwd?: string | null;
      fileManagerAction?: FileManagerAction;
      primaryProjectName?: string;
      secondaryProjectTargets?: readonly OpenInProjectTarget[];
      presentation?: "toolbar" | "menu" | "icon-menu";
      targetLabel?: string;
    } = {},
  ) {
    await act(async () => {
      for (const listener of state.listeners) listener();
      const node = (
        <OpenInPicker
          environmentId={selected}
          keybindings={DEFAULT_RESOLVED_KEYBINDINGS}
          availableEditors={availableEditors}
          openInCwd={openInCwd}
          fileManagerAction={fileManagerAction}
          displayMode={panel ? "panel" : "toolbar"}
          compact={!panel}
          presentation={presentation}
          primaryProjectName={primaryProjectName}
          secondaryProjectTargets={secondaryProjectTargets}
          targetLabel={targetLabel}
        />
      );
      await screen.rerender(node);
    });
  }

  function byLabel(label: string) {
    const element = document.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`);
    expect(element, label).not.toBeNull();
    return element!;
  }

  const primaryButton = () => byLabel("Open file in preferred editor");
  const menuItems = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  const regions = () => [...document.querySelectorAll('body > [aria-live="polite"]')];

  async function click(element: HTMLElement) {
    await act(async () => element.click());
  }

  async function openMenuItem(label: string) {
    await click(byLabel("Choose editor"));
    let item: HTMLElement | undefined;
    await vi.waitFor(() => {
      item = menuItems().find(
        (candidate) =>
          candidate.querySelector('[data-slot="menu-item-label"]')?.textContent === label,
      );
      expect(item).toBeDefined();
    });
    return item!;
  }

  async function spoken() {
    await act(async () => vi.advanceTimersByTime(250));
    return regions()
      .map((region) => region.textContent)
      .join("");
  }

  function clearRegions() {
    for (const region of regions()) region.textContent = "";
  }

  async function pressOpenFavorite(mac = false) {
    const event = new KeyboardEvent("keydown", {
      key: "o",
      ctrlKey: !mac,
      metaKey: mac,
      bubbles: true,
      cancelable: true,
    });
    await act(async () => document.body.dispatchEvent(event));
    return event;
  }

  function FavoriteEditorFallback() {
    useOpenFavoriteEditorShortcut({
      enabled: true,
      environmentId: selected,
      keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
      availableEditors: editors,
      openInCwd: "/work/project",
    });
    return null;
  }

  const environment = stack.move();
  return {
    screen,
    renderPicker,
    byLabel,
    primaryButton,
    menuItems,
    click,
    openMenuItem,
    spoken,
    clearRegions,
    pressOpenFavorite,
    FavoriteEditorFallback,
    [Symbol.asyncDispose]: () => environment.disposeAsync(),
  };
}

describe("host editor access", () => {
  it("uses the selected grant for both the button and a retained shortcut", async () => {
    await using fixture = await setup();
    const { renderPicker, byLabel, primaryButton, click, pressOpenFavorite } = fixture;
    state.allowed.add(selected);
    await renderPicker();
    // Revoke without rerendering to exercise execution-time grant checks.
    state.allowed.delete(selected);
    state.allowed.add(primary);
    await click(primaryButton());
    // The shortcut is consumed and opens nothing once the grant is gone.
    expect((await pressOpenFavorite()).defaultPrevented).toBe(true);
    expect(state.run).not.toHaveBeenCalled();
    expect(state.setPreferred).not.toHaveBeenCalled();

    await renderPicker();
    expect(primaryButton().disabled).toBe(true);
    expect(byLabel("Choose editor").disabled).toBe(true);
    expect((await pressOpenFavorite()).defaultPrevented).toBe(false);
  });
});

describe("file manager", () => {
  it("waits for the path's type, then shows a file in its folder", async () => {
    await using fixture = await setup();
    const { renderPicker, primaryButton, click, pressOpenFavorite } = fixture;
    state.allowed.add(selected);
    const openInCwd = "/work/project/notes.md";
    await renderPicker(["file-manager"], false, { openInCwd, fileManagerAction: "unavailable" });

    expect(primaryButton().disabled).toBe(true);
    await click(primaryButton());
    expect((await pressOpenFavorite()).defaultPrevented).toBe(false);
    expect(state.run).not.toHaveBeenCalled();

    // A failed open is not announced, so no timer outlives the test.
    state.run.mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("No file manager"))));
    await renderPicker(["file-manager"], false, { openInCwd, fileManagerAction: "reveal" });
    await click(primaryButton());
    expect(state.run.mock.calls).toEqual([
      [
        {
          environmentId: selected,
          input: { cwd: openInCwd, editor: "file-manager", reveal: true },
        },
      ],
    ]);
  });
});

describe("remote editor links", () => {
  it("opens the link from the fallback when the picker is not mounted", async () => {
    await using fixture = await setup();
    const { screen, pressOpenFavorite, FavoriteEditorFallback } = fixture;
    state.remote = { mode: "remote-links", host: { kind: "ssh-alias", host: "sol" } };
    // A successful open would announce on a real timer that fires in the next test.
    state.openUrl.mockResolvedValueOnce(false);
    await act(async () => screen.rerender(<FavoriteEditorFallback />));

    expect((await pressOpenFavorite()).defaultPrevented).toBe(true);
    expect(state.openUrl).toHaveBeenCalledWith(expect.stringContaining("ssh-remote+sol"));
    expect(state.run).not.toHaveBeenCalled();
  });

  it("explains why a phone or tablet browser has no editor to open", async () => {
    await using fixture = await setup();
    const { renderPicker, byLabel, primaryButton, menuItems, click, pressOpenFavorite } = fixture;
    state.remote = { mode: "remote-links", host: { kind: "ssh-alias", host: "sol" } };
    state.clientEditors = [];
    await renderPicker();

    expect(primaryButton().disabled).toBe(true);
    expect((await pressOpenFavorite()).defaultPrevented).toBe(false);
    await click(byLabel("Choose editor"));
    await vi.waitFor(() =>
      expect(menuItems().map((item) => item.textContent)).toEqual([
        "Open from a computer to edit on Test host",
      ]),
    );
    expect(menuItems()[0]!.getAttribute("aria-disabled")).toBe("true");
    expect(state.openUrl).not.toHaveBeenCalled();
  });
});

describe("open in editor announcement", () => {
  it("speaks only after the shortcut opened the editor, from the picker or the fallback", async () => {
    await using fixture = await setup();
    const {
      screen,
      renderPicker,
      spoken,
      clearRegions,
      pressOpenFavorite,
      FavoriteEditorFallback,
    } = fixture;
    state.allowed.add(selected);
    await renderPicker();
    using _timers = fakeTimers();
    const refuse = () =>
      state.run.mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("No editor"))));

    refuse();
    await pressOpenFavorite();
    expect(await spoken()).toBe("");
    await pressOpenFavorite();
    expect(await spoken()).toBe("Opened in VS Code");

    clearRegions();
    await act(async () => screen.rerender(<FavoriteEditorFallback />));
    refuse();
    await pressOpenFavorite();
    expect(await spoken()).toBe("");
    await pressOpenFavorite();
    expect(await spoken()).toBe("Opened in VS Code");
  });
});

describe("panel editor picker", () => {
  const panelEditors: readonly EditorId[] = ["file-manager", "vscode"];
  const lastEditorKey = "zerocode:last-editor";

  async function expectSpokenAndCleared(spoken: () => Promise<string>, expected: string) {
    expect(await spoken()).toBe(expected);
    await act(async () => vi.advanceTimersByTime(7_000));
  }

  async function expectDropdownChoice(
    fixture: Awaited<ReturnType<typeof setup>>,
    {
      itemLabel,
      editor,
      primaryLabel,
      announcement,
    }: {
      itemLabel: string;
      editor: EditorId;
      primaryLabel: string;
      announcement: string;
    },
  ) {
    const { renderPicker, byLabel, click, openMenuItem, spoken } = fixture;
    state.allowed.add(selected);
    window.localStorage.setItem(lastEditorKey, JSON.stringify("file-manager"));
    await renderPicker(panelEditors, true);
    expect(byLabel("Open in Files")).toBeTruthy();

    const item = await openMenuItem(itemLabel);
    using _timers = fakeTimers();
    await click(item);

    expect(state.run.mock.calls).toEqual([
      [
        {
          environmentId: selected,
          input: { cwd: "/work/project", editor },
        },
      ],
    ]);
    expect(state.setPreferred).toHaveBeenCalledWith(editor);
    expect(window.localStorage.getItem(lastEditorKey)).toBe(JSON.stringify(editor));
    expect(byLabel(primaryLabel)).toBeTruthy();
    await expectSpokenAndCleared(spoken, announcement);
  }

  it("opens Files and announces when clicking the primary Open in Files button", async () => {
    await using fixture = await setup();
    const { renderPicker, byLabel, click, spoken } = fixture;
    state.allowed.add(selected);
    window.localStorage.setItem(lastEditorKey, JSON.stringify("file-manager"));
    await renderPicker(panelEditors, true);

    using _timers = fakeTimers();
    await click(byLabel("Open in Files"));

    expect(state.run.mock.calls).toEqual([
      [
        {
          environmentId: selected,
          input: { cwd: "/work/project", editor: "file-manager" },
        },
      ],
    ]);
    await expectSpokenAndCleared(spoken, "Opened in Files");
  });

  it("opens Files and keeps it preferred when clicking Files in Choose editor", async () => {
    await using fixture = await setup();
    await expectDropdownChoice(fixture, {
      itemLabel: "Files",
      editor: "file-manager",
      primaryLabel: "Open in Files",
      announcement: "Opened in Files",
    });
  });

  it("opens VS Code and updates preferred editor when clicking VS Code in Choose editor", async () => {
    await using fixture = await setup();
    await expectDropdownChoice(fixture, {
      itemLabel: "VS Code",
      editor: "vscode",
      primaryLabel: "Open in VS Code",
      announcement: "Opened in VS Code",
    });
  });

  it("disables the Files menu item when fileManagerAction is unavailable", async () => {
    await using fixture = await setup();
    const { renderPicker, click, openMenuItem } = fixture;
    state.allowed.add(selected);
    await renderPicker(panelEditors, true, { fileManagerAction: "unavailable" });

    const filesItem = await openMenuItem("Files");
    expect(filesItem.getAttribute("aria-disabled")).toBe("true");
    await click(filesItem);

    expect(state.run).not.toHaveBeenCalled();
    expect(state.setPreferred).not.toHaveBeenCalled();
  });

  it("opens a secondary Super Project target via the Other projects submenu while primary still opens the primary folder", async () => {
    await using fixture = await setup();
    const { renderPicker, byLabel, click, menuItems } = fixture;
    state.allowed.add(selected);
    window.localStorage.setItem(lastEditorKey, JSON.stringify("vscode"));
    const secondaryTargets: readonly OpenInProjectTarget[] = [
      { id: ProjectId.make("proj-api"), name: "API Service", cwd: "/work/api" },
      { id: ProjectId.make("proj-web"), name: "Web Client", cwd: "/work/web" },
    ];
    await renderPicker(panelEditors, true, {
      openInCwd: "/work/primary",
      primaryProjectName: "Primary App",
      secondaryProjectTargets: secondaryTargets,
    });

    // Primary button still opens the primary project folder.
    await click(byLabel("Open in VS Code"));
    expect(state.run).toHaveBeenLastCalledWith({
      environmentId: selected,
      input: { cwd: "/work/primary", editor: "vscode" },
    });
    state.run.mockClear();

    // Opening Choose editor shows the Other projects submenus for managed projects.
    await click(byLabel("Choose editor"));
    let apiTrigger: HTMLElement | undefined;
    await vi.waitFor(() => {
      apiTrigger = [
        ...document.querySelectorAll<HTMLElement>('[data-slot="menu-sub-trigger"]'),
      ].find(
        (candidate) =>
          candidate.querySelector('[data-slot="menu-item-label"]')?.textContent === "API Service",
      );
      expect(apiTrigger).toBeDefined();
    });
    await click(apiTrigger!);

    let subVsCode: HTMLElement | undefined;
    await vi.waitFor(() => {
      const subPopups = [
        ...document.querySelectorAll<HTMLElement>('[data-slot="menu-sub-content"]'),
      ];
      const items = subPopups.flatMap((popup) => [
        ...popup.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      ]);
      subVsCode = items.find(
        (candidate) =>
          candidate.querySelector('[data-slot="menu-item-label"]')?.textContent === "VS Code",
      );
      expect(subVsCode).toBeDefined();
    });
    await click(subVsCode!);

    expect(state.run.mock.calls).toEqual([
      [
        {
          environmentId: selected,
          input: { cwd: "/work/api", editor: "vscode" },
        },
      ],
    ]);
    await vi.waitFor(() => expect(menuItems().length).toBe(0));
  });

  it("opens a specific project in any editor via icon-menu presentation without claiming the favorite shortcut", async () => {
    await using fixture = await setup();
    const { renderPicker, byLabel, click, menuItems } = fixture;
    state.allowed.add(selected);
    await renderPicker(panelEditors, true, {
      openInCwd: "/work/api",
      presentation: "icon-menu",
      targetLabel: "API Service",
    });

    const trigger = byLabel("Open API Service in editor");
    expect(trigger.hasAttribute(OPEN_FAVORITE_EDITOR_ATTRIBUTE)).toBe(false);

    await click(trigger);
    let filesItem: HTMLElement | undefined;
    await vi.waitFor(() => {
      filesItem = menuItems().find(
        (candidate) =>
          candidate.querySelector('[data-slot="menu-item-label"]')?.textContent === "Files",
      );
      expect(filesItem).toBeDefined();
    });
    await click(filesItem!);

    expect(state.run.mock.calls).toEqual([
      [
        {
          environmentId: selected,
          input: { cwd: "/work/api", editor: "file-manager" },
        },
      ],
    ]);
  });
});
