import { PrimaryConnectionTarget } from "@zerocode/client-runtime/connection";
import {
  type DataImportState,
  type DataTransferAction,
  DataTransferError,
  type DataTransferStatus,
  type DesktopDownloadResult,
  EnvironmentId,
  FilesystemBrowseError,
  type FilesystemBrowseResult,
  ProjectId,
  ServerConfig,
} from "@zerocode/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render, stubGlobal } from "../../../test/render";
import "../../index.css";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import type { EnvironmentPresentation } from "../../state/environments";

const state = vi.hoisted(() => ({
  actions: [] as DataTransferAction[],
  addToast: vi.fn(),
  allowed: true,
  answer: null as Effect.Effect<void, DataTransferError> | null,
  environments: [] as EnvironmentPresentation[],
  /** What each existing folder holds, by its path with a trailing separator. */
  folders: {} as Record<string, readonly string[]>,
  startImport: () => {},
  status: null as unknown,
}));

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: () => ({
    isReady: true,
    networkStatus: "online" as const,
    environments: state.environments,
    presentationById: new Map(),
  }),
  usePrimaryEnvironmentId: () => state.environments[0]!.environmentId,
  usePrimaryEnvironment: () => state.environments[0]!,
}));
vi.mock(import("../../state/session"), async (original) => {
  const actual = await original();
  const connection = { httpBaseUrl: "http://work-pc:4100" };
  return {
    ...actual,
    environmentSession: {
      ...actual.environmentSession,
      preparedConnectionValueAtom: (() => Atom.make(Option.some(connection))) as never,
    },
    readPreparedConnection: (() => connection) as never,
    useEnvironmentScope: () => true,
    useEnvironmentsWithScope: () => new Set(state.environments.map((entry) => entry.environmentId)),
  };
});
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () => [],
  useServerConfigs: () => new Map(),
}));
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { startDataImport, runDataTransferAction } = actual.serverEnvironment;
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      dataTransfer: (() => state.status) as never,
      startDataImport: {
        ...startDataImport,
        run: (() =>
          Effect.sync(() => {
            state.startImport();
            return { uploadPath: "/import/token" };
          })) as never,
      },
      runDataTransferAction: {
        ...runDataTransferAction,
        permissionAtom: () => Atom.make(state.allowed),
        run: ((_registry: unknown, request: { readonly input: DataTransferAction }) => {
          state.actions.push(request.input);
          return state.answer ?? Effect.void;
        }) as never,
      },
    },
  };
});
vi.mock(import("../../state/filesystem"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
    filesystemEnvironment: {
      ...actual.filesystemEnvironment,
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
    } as unknown as typeof actual.filesystemEnvironment,
  };
});
vi.mock(import("../ui/toast"), async (original) => {
  const actual = await original();
  return { ...actual, toastManager: { ...actual.toastManager, add: state.addToast } };
});

import { DataTransferSection } from "./DataTransferSettings";
import { SettingsScopeProvider } from "./SettingsScopeContext";

const decodeServerConfig = Schema.decodeSync(ServerConfig);

function environment(id: string, label: string, dataTransfer = true): EnvironmentPresentation {
  const environmentId = EnvironmentId.make(id);
  return {
    environmentId,
    label,
    displayUrl: `http://${id}:4100`,
    relayManaged: false,
    entry: {
      target: new PrimaryConnectionTarget({
        environmentId,
        label,
        httpBaseUrl: `http://${id}:4100`,
        wsBaseUrl: `ws://${id}:4100/ws`,
      }),
      profile: Option.none(),
      enabled: true,
    },
    connection: { phase: "connected", error: null, traceId: null },
    refusedRouteIds: [],
    serverConfig: decodeServerConfig({
      environment: {
        environmentId,
        label,
        platform: { os: "linux", arch: "x64" },
        serverVersion: "1.0.0",
        orchestrationProtocolVersion: 2,
        capabilities: { dataTransfer },
      },
      auth: {
        policy: "loopback-browser",
        bootstrapMethods: ["one-time-token"],
        sessionMethods: ["browser-session-cookie"],
        sessionCookieName: "zerocode_session",
      },
      cwd: "/home/me",
      keybindingsConfigPath: "/home/me/keybindings.json",
      keybindings: [],
      issues: [],
      providers: [],
      availableEditors: [],
      observability: {
        logsDirectoryPath: "/home/me/logs",
        localTracingEnabled: false,
        otlpTracesEnabled: false,
        otlpMetricsEnabled: false,
      },
      settings: {},
    }),
  };
}

const uploading: DataImportState = { status: "uploading", receivedBytes: 1, sizeBytes: 4 };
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

function setup(
  initial: Partial<DataTransferStatus> = {},
  environments = [environment("work-pc", "WORK-PC")],
) {
  const statusWith = (change: Partial<DataTransferStatus>) =>
    AsyncResult.success<DataTransferStatus>({
      export: { status: "idle" },
      import: { status: "idle" },
      previous: null,
      ...change,
    });
  const status = Atom.make(statusWith(initial));
  const publish = (change: Partial<DataTransferStatus>) =>
    appAtomRegistry.set(status, statusWith(change));
  Object.assign(state, {
    actions: [],
    allowed: true,
    answer: null,
    environments,
    folders: {},
    startImport: () => publish({ import: uploading }),
    status,
  });
  state.addToast.mockReset();
  return { publish };
}

const section = (machine?: string) => (
  <AppAtomRegistryProvider>
    <SettingsScopeProvider
      search={machine === undefined ? {} : { machine: EnvironmentId.make(machine) }}
      onChange={() => {}}
    >
      <DataTransferSection />
    </SettingsScopeProvider>
  </AppAtomRegistryProvider>
);

const renderSection = (machine?: string) =>
  render(section(machine), { router: "/settings/maintenance" });

const reviewDialog = page.getByRole("dialog", { name: "Review the import" });

it("exports to a file that can be downloaded, deleted, and tried again", async () => {
  const { publish } = setup();
  await using screen = await renderSection();
  await userEvent.click(screen.getByRole("button", { name: "Export", exact: true }));
  expect(state.actions).toEqual([{ type: "start-export" }]);

  publish({ export: { status: "running", progress: 0.5 } });
  await expect
    .element(screen.getByRole("progressbar", { name: "Export progress" }))
    .toHaveAttribute("aria-valuenow", "50");
  await userEvent.click(screen.getByRole("button", { name: "Cancel the export" }));
  expect(state.actions.at(-1)).toEqual({ type: "discard-export" });

  const downloads: string[][] = [];
  using _click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    downloads.push([this.href, this.download]);
  });
  publish({
    export: {
      status: "ready",
      fileName: "zerocode-export-2026-12-22.sqlite.zst",
      sizeBytes: 1024,
      downloadPath: "/api/data-transfer/export/token",
    },
  });
  await userEvent.click(screen.getByRole("button", { name: "Download" }));
  expect(downloads).toEqual([
    ["http://work-pc:4100/api/data-transfer/export/token", "zerocode-export-2026-12-22.sqlite.zst"],
  ]);
  await userEvent.click(screen.getByRole("button", { name: "Delete the export" }));
  expect(state.actions.at(-1)).toEqual({ type: "discard-export" });

  publish({ export: { status: "failed", reason: "The disk is full." } });
  await expect.element(screen.getByRole("alert")).toHaveTextContent("The disk is full.");
  await userEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(state.actions.at(-1)).toEqual({ type: "start-export" });
});

it("saves the export through the desktop app, and says when that failed", async () => {
  setup({
    export: {
      status: "ready",
      fileName: "zerocode-export-2026-12-22.sqlite.zst",
      sizeBytes: 1024,
      downloadPath: "/api/data-transfer/export/token",
    },
  });
  const saving = Promise.withResolvers<DesktopDownloadResult>();
  const downloadFile = vi.fn(() => saving.promise);
  using _bridge = stubGlobal("desktopBridge", { downloadFile });
  await using screen = await renderSection();
  await userEvent.click(screen.getByRole("button", { name: "Download" }));
  expect(downloadFile).toHaveBeenCalledWith("http://work-pc:4100/api/data-transfer/export/token");
  await expect.element(screen.getByRole("button", { name: "Delete the export" })).toBeDisabled();
  saving.resolve("failed");
  await vi.waitFor(() =>
    expect(state.addToast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Could not download the export" }),
    ),
  );
  await expect.element(screen.getByRole("button", { name: "Delete the export" })).toBeEnabled();
});

it("opens the review by itself only for a file chosen in this window", async () => {
  const { publish } = setup({ import: review });
  using _fetch = stubGlobal("fetch", async (_url: string, request: { body: ArrayBuffer }) =>
    Response.json({ offset: request.body.byteLength }),
  );
  await using screen = await renderSection();
  const next = screen.getByRole("button", { name: "Continue" });
  await expect.element(next).toBeVisible();
  await expect.element(reviewDialog).not.toBeInTheDocument();

  const file = new File(["data"], "export.zst");
  publish({});
  await userEvent.upload(screen.getByLabelText("Export file"), file);
  publish({ import: { status: "preparing", progress: 0.25 } });
  publish({ import: { status: "failed", reason: "This file is not a ZeroCode export." } });
  await expect.element(screen.getByRole("alert")).toBeVisible();
  // The next import comes from another device.
  publish({ import: review });
  await expect.element(next).toBeVisible();
  await expect.element(reviewDialog).not.toBeInTheDocument();

  publish({});
  await userEvent.upload(screen.getByLabelText("Export file"), file);
  publish({ import: { status: "preparing", progress: 0.25 } });
  await expect
    .element(screen.getByRole("progressbar", { name: "Import progress" }))
    .toHaveAttribute("aria-valuenow", "25");
  publish({ import: review });
  await expect.element(reviewDialog).toBeVisible();
});

it("cancels this window's upload also while the connection is lost", async () => {
  const { publish } = setup({ import: uploading });
  const requests: AbortSignal[] = [];
  using _fetch = stubGlobal("fetch", (_url: string, { signal }: { signal: AbortSignal }) => {
    requests.push(signal);
    return new Promise(() => {});
  });
  await using screen = await renderSection();
  const setPhase = (phase: "connected" | "reconnecting") => {
    const [current] = state.environments;
    state.environments = [{ ...current!, connection: { ...current!.connection, phase } }];
    return screen.rerender(section());
  };
  const cancel = screen.getByRole("button", { name: "Cancel the import" });
  await setPhase("reconnecting");
  await expect.element(cancel).toBeDisabled();

  await setPhase("connected");
  publish({});
  await userEvent.upload(screen.getByLabelText("Export file"), new File(["data"], "export.zst"));
  await expect.element(cancel).toBeVisible();
  await setPhase("reconnecting");
  const reconnected = Promise.withResolvers<void>();
  state.answer = Effect.promise(() => reconnected.promise);
  await userEvent.click(cancel);
  // The server still reports the upload, since it has not heard of this.
  await expect.element(screen.getByRole("progressbar")).not.toBeInTheDocument();
  expect(requests.map((signal) => signal.aborted)).toEqual([true]);
  expect(state.actions).toEqual([{ type: "cancel-import", uploadPath: "/import/token" }]);

  await setPhase("connected");
  const choose = screen.getByRole("button", { name: "Choose file" });
  await expect.element(choose).toBeDisabled();
  publish({});
  reconnected.resolve();
  await expect.element(choose).toBeEnabled();
});

it("imports every project with the folder that was picked for it", async () => {
  const { publish } = setup({ import: review });
  state.folders = {
    "/home/me/": ["code", "sites"],
    "/home/me/sites/": ["acme"],
    "/home/me/sites/acme/": [],
  };
  await using screen = await renderSection();
  await userEvent.click(screen.getByRole("button", { name: "Continue" }));
  const changes = reviewDialog.getByRole("button", { name: /^Change the folder of/ });
  expect(changes.elements().map((button) => button.getAttribute("aria-label"))).toEqual(
    ["Site", "App", "Tools"].map((title) => `Change the folder of ${title}`),
  );
  const missing = reviewDialog.getByText("Not found", { exact: true });
  expect(missing.elements()).toHaveLength(1);

  await userEvent.click(changes.first());
  const picker = page.getByRole("dialog", { name: "Folder for Site" });
  // Neither the suggested folder nor its parents exist on this computer.
  await expect.element(picker.getByLabelText("Folder path")).toHaveValue("/home/me/");
  await userEvent.click(picker.getByRole("button", { name: "sites" }));
  await userEvent.click(picker.getByRole("button", { name: "acme" }));
  await userEvent.click(picker.getByRole("button", { name: "Use folder" }));
  await expect.element(picker).not.toBeInTheDocument();
  await expect.element(missing).not.toBeInTheDocument();

  state.answer = Effect.fail(
    new DataTransferError({ reason: "Two projects cannot use the same folder." }),
  );
  const confirm = reviewDialog.getByRole("button", { name: "Import and restart" });
  await userEvent.click(confirm);
  await expect
    .element(reviewDialog.getByRole("alert"))
    .toHaveTextContent("Two projects cannot use the same folder.");

  state.answer = null;
  await userEvent.click(confirm);
  await expect.element(reviewDialog).not.toBeInTheDocument();
  expect(state.actions.at(-1)).toEqual({
    type: "apply-import",
    folders: {
      app: "/home/me/code/app",
      site: "/home/me/sites/acme",
      tools: "/home/me/code/tools",
    },
  });

  publish({ import: { status: "applying" } });
  await expect.element(screen.getByRole("status")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Choose file" })).not.toBeInTheDocument();

  publish({ import: { status: "restart-needed" } });
  await userEvent.click(screen.getByRole("button", { name: "Cancel the change" }));
  expect(state.actions.at(-1)).toEqual({ type: "cancel-import" });
});

it("warns before an import deletes the data an earlier one replaced", async () => {
  const { publish } = setup({ import: review });
  await using screen = await renderSection();
  await userEvent.click(screen.getByRole("button", { name: "Continue" }));
  await expect.element(reviewDialog).toBeVisible();
  const warning = reviewDialog.getByText(/^The data replaced on .+ is deleted\./);
  await expect.element(warning).not.toBeInTheDocument();
  publish({ import: review, previous: { replacedAt: "2026-12-22T10:00:00.000Z" } });
  await expect.element(warning).toBeVisible();
});

it("browses from home when no part of the suggested path exists here", async () => {
  setup({ import: review });
  state.folders = { "~/": ["code"] };
  await using screen = await renderSection();
  await userEvent.click(screen.getByRole("button", { name: "Continue" }));
  await userEvent.click(reviewDialog.getByRole("button", { name: "Change the folder of Site" }));
  const picker = page.getByRole("dialog", { name: "Folder for Site" });
  await expect.element(picker.getByLabelText("Folder path")).toHaveValue("~/");
  await expect.element(picker.getByRole("button", { name: "code" })).toBeVisible();
});

it("keeps a folder picked for one environment out of the review of another", async () => {
  setup({ import: review }, [environment("work-pc", "WORK-PC"), environment("laptop", "LAPTOP")]);
  state.folders = { "/home/me/": ["sites"], "/home/me/sites/": [] };
  await using screen = await renderSection("work-pc");
  const missing = reviewDialog.getByText("Not found", { exact: true });
  await userEvent.click(screen.getByRole("button", { name: "Continue" }));
  await userEvent.click(reviewDialog.getByRole("button", { name: "Change the folder of Site" }));
  const picker = page.getByRole("dialog", { name: "Folder for Site" });
  await userEvent.click(picker.getByRole("button", { name: "sites" }));
  await userEvent.click(picker.getByRole("button", { name: "Use folder" }));
  await expect.element(missing).not.toBeInTheDocument();
  await userEvent.click(reviewDialog.getByRole("button", { name: "Close" }).last());

  await screen.rerender(section("laptop"));
  await expect.element(screen.getByText(/settings on LAPTOP/)).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Continue" }));
  await expect.element(missing).toBeVisible();
});

it("switches back to the replaced data or deletes it, each after a confirmation", async () => {
  setup({ previous: { replacedAt: "2026-12-22T10:00:00.000Z" } });
  await using screen = await renderSection();
  const confirmation = page.getByRole("alertdialog");

  await userEvent.click(screen.getByRole("button", { name: "Delete the replaced data" }));
  await userEvent.click(confirmation.getByRole("button", { name: "Cancel" }));
  await expect.element(confirmation).not.toBeInTheDocument();
  expect(state.actions).toEqual([]);

  await userEvent.click(screen.getByRole("button", { name: "Delete the replaced data" }));
  await userEvent.click(confirmation.getByRole("button", { name: "Delete" }));
  await expect.element(confirmation).not.toBeInTheDocument();
  expect(state.actions).toEqual([{ type: "delete-previous" }]);

  state.answer = Effect.fail(
    new DataTransferError({ reason: "The earlier data is no longer here." }),
  );
  await userEvent.click(screen.getByRole("button", { name: "Switch back" }));
  await userEvent.click(confirmation.getByRole("button", { name: "Switch back" }));
  await vi.waitFor(() =>
    expect(state.addToast).toHaveBeenCalledWith(
      expect.objectContaining({ description: "The earlier data is no longer here." }),
    ),
  );
  expect(state.actions.at(-1)).toEqual({ type: "restore-previous" });
});

it.each([
  { reason: "this connection has no permission", allowed: false, dataTransfer: true },
  { reason: "the server is too old for it", allowed: true, dataTransfer: false },
])("is hidden when $reason", async ({ allowed, dataTransfer }) => {
  setup({}, [environment("work-pc", "WORK-PC", dataTransfer)]);
  state.allowed = allowed;
  await using screen = await renderSection();
  await expect.element(screen.getByRole("heading")).not.toBeInTheDocument();
});

it("asks for one environment when several are selected", async () => {
  setup({}, [environment("work-pc", "WORK-PC"), environment("laptop", "LAPTOP")]);
  await using screen = await renderSection();
  await expect.element(screen.getByText("Export or import your data")).toBeVisible();
  await expect.element(screen.getByRole("button")).not.toBeInTheDocument();
});
