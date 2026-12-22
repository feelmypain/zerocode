import type { UpdateProjectInput } from "@zerocode/client-runtime/state/projects";
import { EnvironmentId, ProjectId, type FilesystemBrowseResult } from "@zerocode/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "../../index.css";
import type { SidebarProjectGroupMember } from "../../sidebarProjectGrouping";

const environmentId = EnvironmentId.make("desk");
const state = vi.hoisted(() => ({
  folders: {} as Record<string, readonly string[]>,
  update: vi.fn<(request: { input: UpdateProjectInput }) => Promise<{ _tag: "Success" }>>(),
}));

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({
    environments: [
      {
        environmentId,
        connection: { phase: "connected" },
        serverConfig: { environment: { platform: { os: "linux" } } },
      },
    ],
  })) as never,
  usePrimaryEnvironmentId: () => environmentId,
  usePrimaryEnvironment: () => null,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));
vi.mock(import("../../state/filesystem"), async (original) => {
  const actual = await original();
  const none = Atom.make(AsyncResult.success({ folders: [] }));
  return {
    ...actual,
    useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
    filesystemEnvironment: {
      ...actual.filesystemEnvironment,
      listFolders: () => none,
      scanFolders: () => none,
      browse: Atom.family(({ input }: { input: { partialPath: string } }) =>
        Atom.make(
          AsyncResult.success<FilesystemBrowseResult>({
            parentPath: input.partialPath,
            entries: (state.folders[input.partialPath] ?? []).map((name) => ({
              name,
              fullPath: `${input.partialPath}${name}`,
            })),
          }),
        ),
      ),
    } as unknown as typeof actual.filesystemEnvironment,
  };
});
vi.mock(import("../../state/use-orchestration-command"), async (original) => ({
  ...(await original()),
  useOrchestrationCommand: (() => state.update) as never,
}));

import { ProjectRepositoriesSettings } from "./ProjectRepositoriesSettings";

const member: SidebarProjectGroupMember = {
  id: ProjectId.make("app"),
  environmentId,
  environmentLabel: "Desk",
  physicalProjectKey: "desk:/home/me/code/app",
  title: "App",
  workspaceRoot: "/home/me/code/app",
  repositoryIdentity: null,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-11-14T00:00:00.000Z",
  updatedAt: "2026-11-14T00:00:00.000Z",
};

const trackedPaths = () =>
  state.update.mock.calls.map(([{ input }]) => input.trackFolders?.map((folder) => folder.path));

it("adds a folder found by browsing or typed as a path", async () => {
  state.folders = { "/home/me/code/": ["app", "shared"], "/home/me/code/shared/": ["packages"] };
  state.update.mockReset().mockResolvedValue({ _tag: "Success" });
  await using screen = await render(<ProjectRepositoriesSettings members={[member]} />);

  await userEvent.click(screen.getByRole("button", { name: "Add folder" }));
  const dialog = page.getByRole("dialog", { name: "Add folder" });
  const path = dialog.getByLabelText("Folder path");
  await expect.element(path).toHaveValue("/home/me/code/");
  await userEvent.click(dialog.getByRole("button", { name: "shared" }));
  await expect.element(path).toHaveValue("/home/me/code/shared/");
  await userEvent.click(dialog.getByRole("button", { name: "Add folder" }));
  await expect.element(dialog).not.toBeInTheDocument();
  expect(trackedPaths()).toEqual([["/home/me/code/shared"]]);

  await userEvent.click(screen.getByRole("button", { name: "Add folder" }));
  await userEvent.fill(path, "/srv/elsewhere");
  await userEvent.keyboard("{Enter}");
  await expect.element(dialog).not.toBeInTheDocument();
  expect(trackedPaths()).toEqual([["/home/me/code/shared"], ["/srv/elsewhere"]]);
});
