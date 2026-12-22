import { RegistryContext } from "@effect/atom-react";
import {
  type DataImportState,
  type DataTransferAction,
  DataTransferError,
  type DataTransferStatus,
  EnvironmentId,
  FilesystemBrowseError,
  type FilesystemBrowseResult,
  ProjectId,
} from "@zerocode/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

interface RowProps {
  readonly label: string;
  readonly description?: string;
  readonly detail?: string;
  readonly disabled?: boolean;
  readonly loading?: boolean;
  readonly onPress: () => void;
}

const { Children, Row, state } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => children,
  Row: ({ label, description, detail, disabled, loading, onPress }: RowProps) => (
    <button aria-label={label} disabled={disabled || loading} onClick={onPress}>
      {[description, detail].filter(Boolean).join(", ")}
    </button>
  ),
  state: {
    actions: [] as DataTransferAction[],
    alert: vi.fn(),
    answer: null as unknown,
    awake: new Set<string>(),
    confirm: vi.fn(),
    denied: false,
    directories: new Set<string>(),
    download: vi.fn(),
    fetch: vi.fn(),
    /** What each existing folder holds, by its path with a trailing separator. */
    folders: {} as Record<string, readonly string[]>,
    navigation: { navigate: vi.fn(), goBack: vi.fn() },
    pathInput: { value: "", onChangeText: (_text: string) => {} },
    phase: "connected",
    picked: { content: "", readable: true, deleted: [] as string[] },
    share: vi.fn(),
    status: null as unknown,
  },
}));

vi.mock(import("@zerocode/contracts"), async (original) => ({
  ...(await original()),
  DATA_IMPORT_CHUNK_BYTES: 4 as never,
}));
vi.mock("expo-document-picker", () => ({
  getDocumentAsync: async () => ({ canceled: false, assets: [{ uri: "file:///cache/picked" }] }),
}));
vi.mock("expo-file-system", () => ({
  FileMode: { ReadOnly: "r" },
  Paths: { cache: "file:///cache" },
  Directory: class Directory {
    uri: string;
    constructor(...parts: Array<string | { uri: string }>) {
      this.uri = parts.map((part) => (typeof part === "string" ? part : part.uri)).join("/");
    }
    get exists() {
      return state.directories.has(this.uri);
    }
    create() {
      state.directories.add(this.uri);
    }
    delete() {
      state.directories.delete(this.uri);
    }
    list() {
      return [...state.directories]
        .filter((uri) => uri.startsWith(`${this.uri}/`))
        .map((uri) => new Directory(uri));
    }
  },
  File: class {
    static downloadFileAsync = state.download;
    exists = true;
    uri: string;
    constructor(...parts: Array<string | { uri: string }>) {
      this.uri = parts.map((part) => (typeof part === "string" ? part : part.uri)).join("/");
    }
    get size() {
      return state.picked.content.length;
    }
    open() {
      if (!state.picked.readable) throw new Error("The file was removed.");
      return {
        offset: 0,
        async readBytes(length: number) {
          const text = state.picked.content.slice(this.offset, this.offset + length);
          return new TextEncoder().encode(text);
        },
        close() {},
      };
    }
    delete() {
      state.picked.deleted.push(this.uri);
    }
  },
}));
vi.mock("expo-keep-awake", () => ({
  activateKeepAwakeAsync: async (tag: string) => void state.awake.add(tag),
  deactivateKeepAwake: async (tag: string) => void state.awake.delete(tag),
}));
vi.mock("expo-sharing", () => ({ isAvailableAsync: async () => true, shareAsync: state.share }));
vi.mock("expo/fetch", () => ({ fetch: state.fetch }));
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  View: Children,
  Pressable: ({ children, onPress }: { children?: ReactNode; onPress: () => void }) => (
    <button onClick={onPress}>{children}</button>
  ),
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => state.navigation }));
vi.mock("../../components/EnvironmentMachineSymbol", () => ({
  EnvironmentMachineSymbol: () => null,
}));
vi.mock("../../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: Children,
  AppTextInput: (props: typeof state.pathInput) => {
    state.pathInput = props;
    return null;
  },
}));
vi.mock("../../components/ui/Button", () => ({ Button: Row }));
vi.mock("../../components/ui/Dialog", () => ({ alert: state.alert, confirm: state.confirm }));
vi.mock("../../components/ui/ErrorBanner", () => ({
  ErrorBanner: ({ message }: { message: string }) => <p role="alert">{message}</p>,
}));
vi.mock("../../components/ui/ListActionRow", () => ({ ListActionRow: Row }));
vi.mock("../../components/ui/ListRow", () => ({ ListRow: Row }));
vi.mock("../../components/ui/ListRowLayout", () => ({
  ListRowLayout: ({ label }: { label: string }) => <p>{label}</p>,
}));
vi.mock("../../components/ui/NavigationRow", () => ({ NavigationRow: () => null }));
vi.mock("../../components/ui/Progress", () => ({
  Progress: ({ label, value }: { label: string; value: number }) => (
    <progress aria-label={label} value={value} />
  ),
}));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Children }));
vi.mock("../../components/ui/ThemedSwitch", () => ({ ThemedSwitch: () => null }));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "uuid" }));
vi.mock("../../state/entities", () => ({
  useProjects: () => [],
  useServerConfigs: () => new Map([["work-pc", { environment: { platform: { os: "linux" } } }]]),
}));
vi.mock("../../state/filesystem", async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  return {
    filesystemEnvironment: {
      browse: Atom.family(({ input }: { input: { partialPath: string } }) =>
        Atom.make((): AsyncResult.AsyncResult<FilesystemBrowseResult, FilesystemBrowseError> => {
          const parentPath = input.partialPath;
          const names = state.folders[parentPath];
          return names === undefined
            ? AsyncResult.fail(
                new FilesystemBrowseError({
                  partialPath: parentPath,
                  failure: "read_directory_failed",
                  pathMissing: true,
                }),
              )
            : AsyncResult.success({
                parentPath,
                entries: names.map((name) => ({ name, fullPath: `${parentPath}${name}` })),
              });
        }),
      ),
    },
  };
});
vi.mock("../../state/presentation", () => ({
  useEnvironmentPresentation: () => ({
    isReady: true,
    presentation: {
      entry: { target: { label: "WORK-PC" } },
      connection: { phase: state.phase, error: null },
    },
  }),
}));
vi.mock("../../state/projects", () => ({ projectEnvironment: {} }));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    dataTransfer: () => state.status,
    startDataImport: {
      label: "start-data-import",
      run: () => Effect.succeed({ uploadPath: "/import/token" }),
    },
    runDataTransferAction: {
      label: "run-data-transfer-action",
      run: (_registry: unknown, { input }: { readonly input: DataTransferAction }) => {
        state.actions.push(input);
        return state.answer;
      },
    },
  },
}));
vi.mock("../../state/session", async () => {
  const Option = await import("effect/Option");
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const { AuthFilesystemReadScope } = await import("@zerocode/contracts");
  const connection = Option.some({ httpBaseUrl: "https://work.example" });
  const session = { authenticated: true, permissions: [AuthFilesystemReadScope] };
  return {
    environmentSession: {
      // As in the app, an address is only there once something listens for it.
      preparedConnectionValueAtom: Atom.family(() =>
        Atom.make((get) => {
          queueMicrotask(() => get.setSelf(connection));
          return Option.none();
        }),
      ),
      sessionStateAtom: Atom.family(() => Atom.make(AsyncResult.success(session))),
    },
    readEnvironmentScope: () => true,
    useEnvironmentScopeDenied: () => state.denied,
    usePreparedConnection: () => connection,
  };
});
vi.mock("../../state/sourceControl", () => ({ sourceControlEnvironment: {} }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../../state/use-composer-drafts", () => ({}));
vi.mock("../../state/use-remote-environment-registry", () => ({
  useRemoteEnvironmentRuntime: () => ({ connectionState: "connected" }),
}));
vi.mock("../layout/workspace/useSelectWorkspaceDetail", () => ({}));
vi.mock("../projects/SourceControlIcon", () => ({ SourceControlIcon: () => null }));
vi.mock("./components/SettingsScreen", () => ({ SettingsScreen: Children }));
vi.mock("./components/SettingsSection", () => ({ SettingsSection: Children }));

import { isForegroundHandoffActive } from "../../lib/foreground-handoff";
import { appAtomRegistry } from "../../state/atom-registry";
import { chosenFoldersAtom } from "./data-transfer";
import { SettingsDataImportFolderRouteScreen } from "./SettingsDataImportFolderRouteScreen";
import { SettingsDataTransferRouteScreen } from "./SettingsDataTransferRouteScreen";

const environmentId = EnvironmentId.make("work-pc");
const replaced = { replacedAt: "2026-12-21T10:00:00.000Z" };
const exported: DataTransferStatus["export"] = {
  status: "ready",
  fileName: "zerocode-export.zst",
  sizeBytes: 1024,
  downloadPath: "/export/token",
};
const review: DataImportState = {
  status: "review",
  sourceLabel: "OLD-PC",
  exportedAt: "2026-12-22T10:00:00.000Z",
  threadCount: 12,
  projects: [
    { title: "App", folder: "/home/me/code/app", folderFound: true },
    { title: "Site", folder: "/home/me/clients/acme/site", folderFound: false },
    { title: "Tools", folder: "/home/me/code/tools", folderFound: true },
  ].map((project) => ({
    ...project,
    projectId: ProjectId.make(project.title.toLowerCase()),
    threadCount: 4,
    sourceFolder: `/Users/me/${project.title}`,
  })),
};

let root: Root;
let container: HTMLDivElement;
let status: Atom.Writable<AsyncResult.AsyncResult<DataTransferStatus>>;

const setStatus = (change: Partial<DataTransferStatus>) =>
  appAtomRegistry.set(
    status,
    AsyncResult.success({
      export: { status: "idle" },
      import: { status: "idle" },
      previous: null,
      ...change,
    }),
  );
const publish = (change: Partial<DataTransferStatus>) => act(() => setStatus(change));

const show = (page: ReactNode) =>
  act(() =>
    root.render(
      <RegistryContext.Provider value={appAtomRegistry}>{page}</RegistryContext.Provider>,
    ),
  );
const openPage = (change: Partial<DataTransferStatus> = {}) => {
  setStatus(change);
  show(<SettingsDataTransferRouteScreen route={{ params: { environmentId } }} />);
};
const closePage = () => show(null);

const nameOf = (button: Element) => button.getAttribute("aria-label") ?? button.textContent;
const enabled = () => [...container.querySelectorAll<HTMLButtonElement>("button:enabled")];
const offered = () => enabled().map(nameOf);
const row = (name: string) => {
  const found = enabled().find((button) => nameOf(button) === name);
  if (!found) throw new Error(`Missing button: ${name}`);
  return found;
};
const press = (name: string) => act(async () => row(name).click());
/** Waits for work that a press started, and for the page to show its end. */
const settle = (check: () => void) => act(() => vi.waitFor(check));
/** Presses the confirming button of the dialog that opened last. */
const confirm = () => act(async () => state.confirm.mock.lastCall![0].onConfirm());

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  root = createRoot(container);
  status = Atom.make<AsyncResult.AsyncResult<DataTransferStatus>>(AsyncResult.initial()).pipe(
    Atom.keepAlive,
  );
  Object.assign(state, {
    actions: [],
    answer: Effect.void,
    denied: false,
    directories: new Set(),
    folders: {},
    phase: "connected",
    picked: { content: "0123456789", readable: true, deleted: [] },
    status,
  });
  vi.resetAllMocks();
  appAtomRegistry.set(chosenFoldersAtom(environmentId), {});
});

afterEach(async () => {
  act(() => root.unmount());
  // Whatever a test sent or shared is over, so the phone may sleep and the app may restart.
  await vi.waitFor(() => expect(state.awake).toEqual(new Set()));
  expect(isForegroundHandoffActive()).toBe(false);
});

describe("SettingsDataTransferRouteScreen", () => {
  it.each<{ readonly import: DataImportState; readonly actions: readonly string[] }>([
    {
      import: { status: "idle" },
      actions: ["Export", "Choose file", "Switch back", "Delete the replaced data"],
    },
    {
      import: { status: "uploading", receivedBytes: 4, sizeBytes: 10 },
      actions: ["Export", "Cancel the import"],
    },
    { import: { status: "preparing", progress: 0.5 }, actions: ["Export", "Cancel the import"] },
    {
      import: review,
      actions: ["Export", "Cancel the import", "Site", "Import and restart", "App", "Tools"],
    },
    { import: { status: "applying" }, actions: [] },
    { import: { status: "restarting" }, actions: [] },
    { import: { status: "restart-needed" }, actions: ["Export", "Cancel the change"] },
    {
      import: { status: "failed", reason: "This file is not a ZeroCode export." },
      actions: ["Export", "Choose file", "Dismiss", "Switch back", "Delete the replaced data"],
    },
  ])("offers what the server accepts while an import is $import.status", (expected) => {
    openPage({ import: expected.import, previous: replaced });
    expect(offered()).toEqual(expected.actions);
  });

  it("offers nothing without a connection or the permission", () => {
    state.phase = "offline";
    openPage({ export: exported, previous: replaced });
    expect(offered()).toEqual([]);
    closePage();
    state.phase = "connected";
    state.denied = true;
    openPage({ export: exported, previous: replaced });
    expect(offered()).toEqual([]);
  });

  it("exports to a file that can be cancelled, shared, deleted, and tried again", async () => {
    openPage();
    await press("Export");
    expect(state.actions).toEqual([{ type: "start-export" }]);

    publish({ export: { status: "running", progress: 0.5 } });
    expect(container.querySelector("progress")!.value).toBe(0.5);
    await press("Cancel the export");
    expect(state.actions.at(-1)).toEqual({ type: "discard-export" });

    publish({ export: exported });
    state.download.mockRejectedValueOnce(new Error("The network connection was lost."));
    await press("Save or share");
    await settle(() =>
      expect(state.alert).toHaveBeenCalledExactlyOnceWith(
        "Could not share file",
        "Could not download the export. Check the connection and try again.",
      ),
    );
    await press("Save or share");
    await settle(() =>
      expect(state.share).toHaveBeenCalledExactlyOnceWith(
        expect.stringMatching(/\/zerocode-export\.zst$/),
        expect.anything(),
      ),
    );
    expect(state.download.mock.lastCall![0]).toBe("https://work.example/export/token");
    const sharedCopies = () => [...state.directories].filter((uri) => uri.endsWith("-uuid"));
    expect(sharedCopies()).toHaveLength(1);

    state.actions = [];
    await press("Delete the export");
    await settle(() => expect(state.actions).toEqual([{ type: "discard-export" }]));
    expect(sharedCopies()).toEqual([]);

    publish({ export: { status: "failed", reason: "The disk is full." } });
    expect(container.textContent).toContain("The disk is full.");
    await press("Try again");
    expect(state.actions.at(-1)).toEqual({ type: "start-export" });
  });

  it("asks before it switches back to the replaced data or deletes it", async () => {
    openPage({ previous: replaced });
    await press("Switch back");
    await press("Delete the replaced data");
    expect(state.actions).toEqual([]);

    state.answer = Effect.fail(new DataTransferError({ reason: "The folder is in use." }));
    await confirm();
    expect(state.actions).toEqual([{ type: "delete-previous" }]);
    expect(state.alert).toHaveBeenCalledExactlyOnceWith(
      "Could not delete the replaced data",
      "The folder is in use.",
    );

    // The restart can cut off the answer to an action that worked.
    state.answer = Effect.suspend(() => {
      setStatus({ import: { status: "restarting" }, previous: replaced });
      return Effect.fail(new DataTransferError({ reason: "The connection closed." }));
    });
    await press("Switch back");
    await confirm();
    expect(state.actions.at(-1)).toEqual({ type: "restore-previous" });
    expect(state.alert).toHaveBeenCalledOnce();
  });
});

describe("sending an export file", () => {
  it("goes on while the page is closed, then deletes the picked copy", async () => {
    const received: string[] = [];
    const sending = Promise.withResolvers<void>();
    const reopened = Promise.withResolvers<void>();
    state.fetch.mockImplementation(async (url: string, { body }: { body: Uint8Array }) => {
      received.push(`${url} ${new TextDecoder().decode(body)}`);
      sending.resolve();
      await reopened.promise;
      const offset = Number(new URL(url).searchParams.get("offset"));
      return Response.json({ offset: offset + body.byteLength });
    });
    openPage();
    await press("Choose file");
    await act(() => sending.promise);
    expect(state.awake.size).toBe(1);
    expect(isForegroundHandoffActive()).toBe(true);
    closePage();
    openPage({ import: { status: "uploading", receivedBytes: 0, sizeBytes: 10 } });
    expect(container.textContent).toContain("Keep the app open.");
    closePage();
    reopened.resolve();
    await settle(() => expect(state.picked.deleted).toEqual(["file:///cache/picked"]));
    expect(received).toEqual([
      "https://work.example/import/token?offset=0 0123",
      "https://work.example/import/token?offset=4 4567",
      "https://work.example/import/token?offset=8 89",
    ]);
    expect(state.alert).not.toHaveBeenCalled();
    openPage({ import: { status: "uploading", receivedBytes: 0, sizeBytes: 10 } });
    expect(container.textContent).toContain("not from this app");
  });

  it("can be cancelled without a connection, and shows no error", async () => {
    const sending = Promise.withResolvers<AbortSignal>();
    state.fetch.mockImplementation((_url: string, { signal }: { signal: AbortSignal }) => {
      sending.resolve(signal);
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason));
      });
    });
    openPage();
    await press("Choose file");
    const signal = await act(() => sending.promise);
    state.phase = "offline";
    publish({ import: { status: "uploading", receivedBytes: 0, sizeBytes: 10 } });
    expect(offered()).toEqual(["Cancel the import"]);
    await press("Cancel the import");
    await settle(() => expect(state.picked.deleted).toHaveLength(1));
    expect(signal.aborted).toBe(true);
    expect(state.actions).toEqual([{ type: "cancel-import", uploadPath: "/import/token" }]);
    expect(state.alert).not.toHaveBeenCalled();
  });

  it.each([
    { picked: { content: "" }, reason: "The file is empty.", actions: [] },
    {
      picked: { readable: false },
      reason: "The file could not be read. Check that it is still there and choose it again.",
      actions: [{ type: "cancel-import", uploadPath: "/import/token" }],
    },
  ])("says why a file is not sent: $reason", async ({ picked, reason, actions }) => {
    Object.assign(state.picked, picked);
    openPage();
    await press("Choose file");
    await settle(() => expect(state.picked.deleted).toHaveLength(1));
    expect(state.fetch).not.toHaveBeenCalled();
    expect(state.actions).toEqual(actions);
    expect(state.alert).toHaveBeenCalledExactlyOnceWith(
      "Could not send the file to WORK-PC",
      reason,
    );
  });
});

describe("reviewing an import", () => {
  /** Opens the folder page of a project as the row does. */
  const openFolder = async (project: string) => {
    await press(project);
    const [page, params] = state.navigation.navigate.mock.lastCall!;
    expect(page).toBe("SettingsDataImportFolder");
    show(<SettingsDataImportFolderRouteScreen route={{ params }} />);
  };
  const useFolder = async () => {
    await press("Use folder");
    expect(state.navigation.goBack).toHaveBeenCalledOnce();
    state.navigation.goBack.mockClear();
    openPage({ import: review });
  };

  it("imports every project with the folder that was picked for it, once confirmed", async () => {
    state.folders = {
      "/home/me/": ["code", "sites"],
      "/home/me/sites/": ["acme"],
      "/home/me/sites/acme/": [],
    };
    openPage({ import: review });
    expect(row("Site").textContent).toContain("Not found");
    await openFolder("Site");
    // Neither the suggested folder nor its parent exists on this computer.
    expect(state.pathInput.value).toBe("/home/me/");
    await press("sites");
    await press("acme");
    await useFolder();
    expect(row("Site").textContent).not.toContain("Not found");

    await press("Import and restart");
    expect(state.actions).toEqual([]);
    state.answer = Effect.fail(
      new DataTransferError({ reason: "Two projects cannot use the same folder." }),
    );
    await confirm();
    expect(container.querySelector('[role="alert"]')!.textContent).toBe(
      "Two projects cannot use the same folder.",
    );

    state.answer = Effect.void;
    await press("Import and restart");
    await confirm();
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(state.actions.at(-1)).toEqual({
      type: "apply-import",
      folders: {
        app: "/home/me/code/app",
        site: "/home/me/sites/acme",
        tools: "/home/me/code/tools",
      },
    });
  });

  it("marks a picked folder that does not exist, and browses from home without a parent", async () => {
    state.folders = { "~/": ["code"] };
    openPage({ import: review });
    await openFolder("App");
    expect(state.pathInput.value).toBe("~/");
    expect(offered()).toContain("code");
    act(() => state.pathInput.onChangeText("/srv/app"));
    await useFolder();
    expect(row("App").textContent).toBe("4 threads · /srv/app, Not found");
  });

  it("warns before an import deletes the data an earlier one replaced", async () => {
    const warning = expect.stringMatching(/^The data replaced on .+ is deleted\./m);
    openPage({ import: review });
    await press("Import and restart");
    expect(state.confirm.mock.lastCall![0].message).not.toEqual(warning);
    publish({ import: review, previous: replaced });
    await press("Import and restart");
    expect(state.confirm.mock.lastCall![0].message).toEqual(warning);
  });
});
