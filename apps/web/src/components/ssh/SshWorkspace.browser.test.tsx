import "~/index.css";
import { EnvironmentId } from "@zerocode/contracts";
import type { SshAction, SshHost, SshKey, SshSession } from "@zerocode/contracts/ssh";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render, stubGlobal } from "../../../test/render";
import type { GhosttyTerminalSurfaceOptions } from "../../terminal/ghostty/surface";
import { SshTerminal } from "./SshTerminal";
import { SshAuthDialog } from "./SshAuthDialog";
import { SshHostEditor, type HostSubmit } from "./SshHostEditor";
import { SshKeys } from "./SshKeys";
import { SshLibrary } from "./SshLibrary";
import { DEVICE_ORIGIN } from "./sshWorkspace.logic";
import { useSshWorkspace, type SshWorkspace } from "./useSshWorkspace";

const terminal = vi.hoisted(() => ({
  options: undefined as GhosttyTerminalSurfaceOptions | undefined,
  dispose: vi.fn(),
  write: vi.fn(),
  resetAndWrite: vi.fn(),
}));
vi.mock("~/terminal/ghostty/surface", () => ({
  GhosttyTerminalSurface: {
    create: async (_mount: HTMLElement, options: GhosttyTerminalSurfaceOptions) => {
      terminal.options = options;
      return { ...terminal, setTheme: vi.fn(), focus: vi.fn(), resendSize: vi.fn() };
    },
  },
}));

const host: SshHost = {
  id: "store",
  hostname: "192.0.2.3",
  username: "sam",
  label: "Store",
  auth: "password",
  port: 22,
  policy: "auto",
};
const identity: SshKey = {
  id: "key",
  algorithm: "ed25519",
  fingerprint: "SHA256:fixture",
  name: "Laptop",
  publicKey: "ssh-ed25519 test",
  exportable: true,
};
const session: SshSession = { host, id: "s", status: "connecting" };

function fixture(): SshWorkspace {
  return {
    origin: { id: DEVICE_ORIGIN, environmentId: null, label: "This computer", unavailable: null },
    ssh: { request: vi.fn(), subscribe: vi.fn() },
    sessions: [],
    prompts: [],
    outputs: new Set(),
    failure: null,
    retry: vi.fn(),
    dismiss: vi.fn(),
    change: vi.fn(),
    connect: vi.fn(),
    answer: vi.fn(),
    refresh: vi.fn(),
    catalog: {
      hosts: [],
      keys: [],
      groups: [],
      capabilities: {
        keyTypes: ["rsa-4096", "ed25519"],
        kex: ["curve25519-sha256"],
        ciphers: ["aes128-gcm@openssh.com"],
        agent: false,
        ppk: false,
        version: "test",
      },
    },
  };
}

function SignInHarness() {
  const workspace = useSshWorkspace(fixture().origin);
  const prompt = workspace.prompts[0];
  if (!workspace.catalog || !prompt) return null;
  return (
    <SshAuthDialog
      key={prompt.id}
      workspace={{ ...workspace, catalog: workspace.catalog }}
      session={session}
      prompt={prompt}
    />
  );
}

describe("SSH workspace", () => {
  it("scans the open Termius window only on request and saves just the reviewed hosts", async () => {
    const workspace = fixture();
    workspace.catalog = {
      ...workspace.catalog,
      capabilities: { ...workspace.catalog.capabilities, hostImport: "scan", termiusImport: true },
    };
    const build = {
      source: "Termius",
      label: "Build",
      hostname: "build.test",
      username: "sam",
      port: 2222,
      group: "Lab",
    } as const;
    vi.mocked(workspace.ssh.request).mockResolvedValue({
      preview: {
        hosts: [build, { ...build, label: "Reports", hostname: "reports.test" }],
        truncated: false,
        skipped: 0,
      },
    });
    vi.mocked(workspace.change).mockResolvedValue({ imported: 1 });
    await using screen = await render(
      <SshLibrary workspace={workspace} edit={vi.fn()} connect={vi.fn()} remove={vi.fn()} />,
    );
    await screen.getByRole("button", { name: "Import hosts" }).click();
    const dialog = page.getByRole("dialog");
    expect(workspace.ssh.request).not.toHaveBeenCalled();
    await dialog.getByRole("button", { name: "Scan Termius" }).click();
    expect(workspace.ssh.request).toHaveBeenCalledWith({ type: "scanTermius" });
    await expect.element(dialog.getByText("sam@build.test:2222")).toBeVisible();
    expect(workspace.change).not.toHaveBeenCalled();
    await dialog.getByRole("checkbox", { name: "Reports" }).click();
    await dialog.getByRole("button", { name: "Import selected (1)" }).click();
    expect(workspace.change).toHaveBeenCalledWith({ type: "importHosts", hosts: [build] });
    expect(workspace.connect).not.toHaveBeenCalled();
  });

  it("only scans the chosen machine on request and cancels without saving or connecting", async () => {
    const workspace = fixture();
    workspace.catalog = {
      ...workspace.catalog,
      hosts: [host],
      capabilities: { ...workspace.catalog.capabilities, hostImport: "scan" },
    };
    vi.mocked(workspace.ssh.request).mockResolvedValue({
      preview: {
        hosts: [
          {
            source: "PuTTY",
            label: "Copy",
            hostname: host.hostname,
            username: host.username,
            port: host.port,
          },
          {
            source: "MobaXterm",
            label: "Backup",
            hostname: "backup.test",
            port: 2222,
            group: "Team",
          },
        ],
        skipped: 0,
        truncated: false,
      },
    });
    await using screen = await render(
      <SshLibrary workspace={workspace} edit={vi.fn()} connect={vi.fn()} remove={vi.fn()} />,
    );
    await screen.getByRole("button", { name: "Import hosts" }).click();
    const dialog = page.getByRole("dialog");
    expect(dialog.getByRole("button", { name: "Scan Termius" }).query()).toBeNull();
    expect(workspace.ssh.request).not.toHaveBeenCalled();
    await dialog.getByRole("button", { name: "Scan machine" }).click();
    expect(workspace.ssh.request).toHaveBeenCalledWith({ type: "scanHosts" });
    await expect.element(dialog.getByText("Duplicate host")).toBeVisible();
    await expect.element(dialog.getByText("Needs username")).toBeVisible();
    await expect
      .element(dialog.getByRole("button", { name: "Import selected (0)" }))
      .toBeDisabled();
    await dialog.getByLabelText("Username for hosts without one").fill("dev");
    await expect.element(dialog.getByText("dev@backup.test:2222")).toBeVisible();
    await expect.element(dialog.getByRole("button", { name: "Import selected (1)" })).toBeEnabled();
    await dialog.getByRole("button", { name: "Cancel" }).click();
    expect(workspace.change).not.toHaveBeenCalled();
    expect(workspace.connect).not.toHaveBeenCalled();
  });

  it("reviews files on this device and sends only selected host fields to a paired machine", async () => {
    const workspace = fixture();
    workspace.origin = {
      id: "env",
      environmentId: EnvironmentId.make("env"),
      label: "Via remote",
      unavailable: null,
    };
    workspace.catalog = {
      ...workspace.catalog,
      capabilities: { ...workspace.catalog.capabilities, hostImport: "scan" },
    };
    vi.mocked(workspace.change).mockResolvedValue({ imported: 1 });
    await using screen = await render(
      <SshLibrary workspace={workspace} edit={vi.fn()} connect={vi.fn()} remove={vi.fn()} />,
    );
    await screen.getByRole("button", { name: "Import hosts" }).click();
    const dialog = page.getByRole("dialog");
    await userEvent.upload(dialog.getByLabelText("SSH host files"), [
      new File(["address,label,username,group,password\nqa.test,QA,jo,Team,secret"], "termius.csv"),
      new File(["[Bookmarks]\nDB=#109#0%db.test%22%pat%%secret"], "hosts.mxtsessions"),
    ]);
    await expect.element(dialog.getByText("2 of 2 selected")).toBeVisible();
    expect(dialog.element().textContent).not.toContain("secret");
    expect(workspace.change).not.toHaveBeenCalled();
    await dialog.getByRole("checkbox", { name: "DB" }).click();
    await dialog.getByRole("button", { name: "Import selected (1)" }).click();
    expect(workspace.ssh.request).not.toHaveBeenCalled();
    expect(workspace.change).toHaveBeenCalledExactlyOnceWith({
      type: "importHosts",
      hosts: [
        {
          source: "Termius",
          label: "QA",
          hostname: "qa.test",
          username: "jo",
          group: "Team",
          port: 22,
        },
      ],
    });
    expect(workspace.connect).not.toHaveBeenCalled();
  });

  it("blocks blind input while recovering history and retries a failed screen without opening a second session", async () => {
    const workspace = fixture();
    const history = Promise.withResolvers<{ history: string }>();
    const send = vi
      .mocked(workspace.ssh.request)
      .mockReturnValueOnce(history.promise)
      .mockResolvedValue({ history: "recovered" });
    await using screen = await render(
      <SshTerminal
        workspace={workspace}
        session={{ ...session, status: "connected" }}
        edit={vi.fn()}
        reconnect={vi.fn()}
      />,
    );
    const oldInput = terminal.options!.onData;
    oldInput("blind");
    expect(send).toHaveBeenCalledTimes(1);
    history.reject(new Error("stream unavailable"));
    const retry = screen.getByRole("button", { name: "Try again" });
    await expect.element(retry).toBeVisible();
    await retry.click();
    await vi.waitFor(() => expect(terminal.resetAndWrite).toHaveBeenCalledWith("recovered"));
    oldInput("stale");
    terminal.options!.onData("pwd\r");
    expect(send.mock.calls.map(([action]) => action.type)).toEqual(["history", "history", "write"]);
    expect(workspace.connect).not.toHaveBeenCalled();
  });
  it("uses only the selected remote PTY and blocks keyboard input during sign-in, one-off commands and after exit", async () => {
    const workspace = fixture();
    const send = vi
      .mocked(workspace.ssh.request)
      .mockResolvedValue({ history: "welcome", historyOffset: 7 });
    const view = (state: SshSession) => (
      <SshTerminal workspace={workspace} session={state} edit={vi.fn()} reconnect={vi.fn()} />
    );
    await using screen = await render(view(session));
    expect(terminal.resetAndWrite).toHaveBeenCalledWith("welcome");
    const terminalInput = terminal.options!.onData;
    terminalInput("blocked");
    const connected = { ...session, status: "connected" as const, fingerprint: "SHA256:fixture" };
    await screen.rerender(view(connected));
    terminalInput("pwd\r");
    await screen.rerender(view({ ...connected, oneOff: true }));
    terminalInput("blocked");
    await screen.rerender(view({ ...connected, status: "exited" }));
    terminalInput("blocked");
    expect(send.mock.calls.map(([action]) => action)).toEqual([
      { type: "history", sessionId: session.id },
      { type: "write", sessionId: session.id, data: "pwd\r" },
    ]);
    await screen.unmount();
    terminalInput("blocked");
    expect(terminal.dispose).toHaveBeenCalledOnce();
    expect(workspace.outputs.size).toBe(0);
    expect(send).toHaveBeenCalledTimes(2);
  });
  it("recovers a pending desktop prompt and answers through the private channel, without reconnecting or writing to the shell", async () => {
    const prompt = { id: "protected", sessionId: session.id, kind: "password", message: "Verify" };
    const sshRequest = vi.fn(async (action: SshAction) => {
      if (action.type === "catalog") return { catalog: fixture().catalog };
      if (action.type === "sessions") return { sessions: [session], prompts: [prompt] };
      return {};
    });
    const release = vi.fn();
    using _bridge = stubGlobal("desktopBridge", { sshRequest, onSshEvent: () => release });
    await using screen = await render(<SignInHarness />);
    const answer = page.getByLabelText("Server password");
    await expect.element(answer).toHaveAttribute("type", "password");
    await answer.fill("test-only");
    await page.getByRole("button", { name: "Continue" }).click();
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    expect(sshRequest.mock.calls.map(([action]) => action.type)).toEqual([
      "catalog",
      "sessions",
      "answer",
    ]);
    expect(sshRequest).toHaveBeenLastCalledWith({
      type: "answer",
      id: prompt.id,
      sessionId: session.id,
      value: "test-only",
    });
    await screen.unmount();
    expect(release).toHaveBeenCalledOnce();
  });
  it("normalizes pasted destinations, keeps a failed draft, and retries with the original profile ID", async () => {
    const submit = vi
      .fn<HostSubmit>()
      .mockRejectedValueOnce(new Error("Connection failed"))
      .mockResolvedValue(undefined);
    await using screen = await render(<SshHostEditor workspace={fixture()} submit={submit} />);
    await screen.getByLabelText("Server address").fill("ssh -p 2222 deploy@example.com");
    await screen.getByRole("button", { name: "Connect once" }).click();
    await expect.element(screen.getByText("Connection failed")).toBeVisible();
    await expect.element(screen.getByLabelText("Server address")).toHaveValue("example.com");
    await expect.element(screen.getByLabelText("Username")).toHaveValue("deploy");
    await expect.element(screen.getByLabelText("Port")).toHaveValue("2222");
    expect(submit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        hostname: "example.com",
        username: "deploy",
        port: 2222,
        auth: "password",
      }),
      "once",
      undefined,
    );
    await screen.getByRole("button", { name: "Save and connect" }).click();
    expect(submit).toHaveBeenLastCalledWith(submit.mock.calls[0]?.[0], "connect", undefined);
  });

  it("reviews an editable group proposal without saving or connecting until the user submits it", async () => {
    const submit = vi.fn<HostSubmit>().mockResolvedValue(undefined);
    const workspace = fixture();
    await using screen = await render(
      <SshHostEditor
        workspace={workspace}
        proposal={{
          id: "p",
          threadId: "thread",
          action: "profile",
          host: host.hostname,
          label: host.label,
          group: "Production",
        }}
        submit={submit}
      />,
    );
    expect(submit).not.toHaveBeenCalled();
    await screen.getByLabelText("Username").fill("sam");
    await screen.getByRole("button", { name: "Save host" }).click();
    const [target, mode, group] = submit.mock.calls[0]!;
    expect(mode).toBe("save");
    expect(group?.name).toBe("Production");
    expect(target).toMatchObject({ label: "Store", username: "sam", groupId: group?.id });
    expect(workspace.connect).not.toHaveBeenCalled();
  });

  it("uses Ed25519 by default and replaces secret fields with a public key after generation", async () => {
    const workspace = fixture();
    vi.mocked(workspace.change).mockResolvedValue({ key: identity });
    await using screen = await render(<SshKeys workspace={workspace} importOnOpen={false} />);
    await screen.getByRole("button", { name: "Generate key pair" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabelText("Key name").fill(identity.name);
    await dialog.getByLabelText("New passphrase").fill("test-only");
    await dialog.getByLabelText("Confirm passphrase").fill("test-only");
    await dialog.getByRole("button", { name: "Generate key pair" }).click();
    await expect.element(dialog.getByRole("button", { name: "Copy public key" })).toBeVisible();
    await expect.element(dialog.getByText(identity.fingerprint)).toBeVisible();
    expect(dialog.element().querySelector('input[type="password"]')).toBeNull();
    expect(workspace.change).toHaveBeenCalledWith(
      expect.objectContaining({ type: "generateKey", algorithm: "ed25519" }),
    );
  });

  it("does not allow importing or exporting private keys via a paired machine", async () => {
    const workspace = fixture();
    workspace.origin = {
      id: "env",
      environmentId: EnvironmentId.make("env"),
      label: "Via remote",
      unavailable: null,
    };
    workspace.catalog = { ...workspace.catalog, keys: [identity] };
    await using screen = await render(<SshKeys workspace={workspace} importOnOpen />);
    expect(screen.getByRole("button", { name: "Import key" }).query()).toBeNull();
    expect(page.getByRole("dialog").query()).toBeNull();
    await screen.getByRole("button", { name: "Manage Laptop" }).click();
    await expect.element(page.getByRole("menuitem", { name: "Rename key" })).toBeVisible();
    expect(page.getByText("Export encrypted backup").query()).toBeNull();
    expect(workspace.ssh.request).not.toHaveBeenCalled();
  });

  it("moves a host via its menu without altering credentials", async () => {
    const workspace = fixture();
    const saved = { ...host, auth: "key" as const, keyId: identity.id };
    workspace.catalog = {
      ...workspace.catalog,
      groups: [{ id: "g", name: "Team" }],
      hosts: [saved],
      keys: [identity],
    };
    vi.mocked(workspace.change).mockResolvedValue({});
    await using screen = await render(
      <SshLibrary workspace={workspace} edit={vi.fn()} connect={vi.fn()} remove={vi.fn()} />,
    );
    await screen.getByRole("button", { name: "Manage Store" }).click();
    await page.getByRole("menuitem", { name: "Move to group" }).click();
    await page.getByRole("menuitem", { name: "Team" }).click();
    expect(workspace.change).toHaveBeenCalledWith({
      type: "saveHost",
      host: { ...saved, groupId: "g" },
    });
  });

  it("requires a fingerprint before trusting and sends null when cancelled", async () => {
    const workspace = fixture();
    vi.mocked(workspace.answer).mockResolvedValue(undefined);
    const prompt = {
      id: "verify",
      sessionId: session.id,
      kind: "trust" as const,
      message: "Verify server",
    };
    await using screen = await render(
      <SshAuthDialog workspace={workspace} session={session} prompt={prompt} />,
    );
    expect(screen.container.querySelector("input")).toBeNull();
    await expect.element(page.getByRole("button", { name: "Trust and continue" })).toBeDisabled();
    await page.getByRole("button", { name: "Cancel" }).click();
    expect(workspace.answer).toHaveBeenCalledWith(prompt, null);
  });
});
