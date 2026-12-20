import type { SshAgentClient, SshClient } from "@zerocode/client-runtime/ssh";
import { EnvironmentId, ThreadId } from "@zerocode/contracts";
import type { SshAgentRequest, SshSession } from "@zerocode/contracts/ssh";
import { describe, expect, it, vi } from "vite-plus/test";
import { approveLiveSshAction, reviewedOutput, type SshAttachment } from "./sshApproval";

const session: SshSession = {
  id: "terminal",
  status: "connected",
  fingerprint: "SHA256:fixture",
  host: {
    id: "store",
    hostname: "192.0.2.3",
    username: "sam",
    label: "Store",
    auth: "password",
    port: 22,
    policy: "auto",
  },
};
const request: SshAgentRequest = {
  id: "r",
  threadId: "t",
  sessionId: session.id,
  action: "execute",
  command: "pwd",
  origin: "device",
  fingerprint: session.fingerprint,
};
function harness() {
  const send = vi.fn<SshClient["request"]>().mockResolvedValue({ sessions: [session] });
  const claim = vi.fn<SshAgentClient["claim"]>().mockResolvedValue(undefined);
  const complete = vi.fn<SshAgentClient["complete"]>().mockResolvedValue(undefined);
  const link: SshAttachment = {
    thread: { environmentId: EnvironmentId.make("e"), threadId: ThreadId.make("t") },
    title: "Chat",
    origin: { id: "device", label: "Computer", environmentId: null },
    session,
    ssh: { request: send, subscribe: () => () => {} },
    agent: { watch: vi.fn(), attach: vi.fn(), detach: vi.fn(), decline: vi.fn(), claim, complete },
  };
  return { link, send, claim, complete };
}

describe("SSH approvals", () => {
  it("refuses a one-off command even if the server still reports a connected session", async () => {
    const { link, send, claim } = harness();
    send.mockResolvedValue({ sessions: [{ ...session, oneOff: true }] });
    await expect(approveLiveSshAction(link, request, () => true)).rejects.toThrow();
    expect(claim).not.toHaveBeenCalled();
  });
  it("claims before one exact command and never returns output without a separate approved read", async () => {
    const { link, send, claim, complete } = harness();
    await approveLiveSshAction(link, request, () => true);
    expect(send.mock.calls.map(([action]) => action.type)).toEqual([
      "sessions",
      "sessions",
      "write",
    ]);
    expect(send).toHaveBeenLastCalledWith({ type: "write", sessionId: "terminal", data: "pwd\r" });
    expect(claim.mock.invocationCallOrder[0]).toBeLessThan(send.mock.invocationCallOrder[2]!);
    expect(complete).toHaveBeenCalledWith(request, { message: expect.stringContaining("unknown") });
    claim.mockRejectedValueOnce(new Error("Already claimed"));
    await expect(approveLiveSshAction(link, request, () => true)).rejects.toThrow(
      "Already claimed",
    );
    expect(send.mock.calls.filter(([action]) => action.type === "write")).toHaveLength(1);
  });
  it.each([
    { threadId: "other" },
    { origin: "remote" },
    { sessionId: "new" },
    { fingerprint: "changed" },
    { fingerprint: undefined },
  ])("refuses a mismatched review %o before claiming", async (fields) => {
    const { link, send, claim } = harness();
    await expect(
      approveLiveSshAction(link, { ...request, ...fields }, () => true),
    ).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
  });
  it("does not inject input if a prompt appeared while waiting for approval", async () => {
    const { link, send } = harness();
    send.mockResolvedValueOnce({ sessions: [session] }).mockResolvedValueOnce({
      sessions: [session],
      prompts: [{ id: "p", sessionId: "terminal", kind: "password", message: "password" }],
    });
    await expect(approveLiveSshAction(link, request, () => true)).rejects.toThrow();
    expect(send.mock.calls.map(([action]) => action.type)).toEqual(["sessions", "sessions"]);
  });
  it("aborts if a human takes control during the claim", async () => {
    const { link, send, claim } = harness();
    let live = true;
    claim.mockImplementationOnce(async () => {
      live = false;
    });
    await expect(approveLiveSshAction(link, request, () => live)).rejects.toThrow();
    expect(send.mock.calls.map(([action]) => action.type)).toEqual(["sessions"]);
  });
  it.each(["", "a\nb", "a\rb", "a\u0003", "a\u202eb", "-----BEGIN OPENSSH PRIVATE KEY-----"])(
    "denies hidden input in commands",
    async (command) => {
      const { link, send } = harness();
      await expect(
        approveLiveSshAction(link, { ...request, command }, () => true),
      ).rejects.toThrow();
      expect(send.mock.calls.some(([action]) => action.type === "write")).toBe(false);
    },
  );
  it("returns only the approved snapshot, independently of newer output", async () => {
    const { link, send, complete } = harness();
    const read = { ...request, action: "read", command: undefined } as const;
    const preview = reviewedOutput("x".repeat(8192) + "\u001b[31mred\u001b[0m\r\n");
    expect(preview).toHaveLength(4096);
    expect(preview.endsWith("red\n")).toBe(true);
    await approveLiveSshAction(link, read, () => true, preview);
    expect(send.mock.calls.map(([action]) => action.type)).toEqual(["sessions", "sessions"]);
    expect(complete).toHaveBeenCalledWith(read, { message: expect.any(String), output: preview });
  });
  it.each([
    "-----BEGIN RSA PRIVATE KEY-----\n" + "x".repeat(8000),
    "PuTTY-User-Key-File-3: abc",
    "PASSWORD=hidden",
    "Authorization: Bearer hidden",
  ])("blocks recognized secrets before truncating", (input) => {
    expect(() => reviewedOutput(input)).toThrow("sensitive");
  });
});
