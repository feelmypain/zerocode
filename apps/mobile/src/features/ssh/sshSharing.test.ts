import type { SshAgentClient, SshClient } from "@zerocode/client-runtime/ssh";
import { EnvironmentId, ThreadId } from "@zerocode/contracts";
import type {
  SshAction,
  SshAgentRequest,
  SshEvent,
  SshReply,
  SshSession,
} from "@zerocode/contracts/ssh";
import { describe, expect, it, vi } from "vite-plus/test";
import { SshSharing } from "./sshSharing";

function fixture() {
  const sharing = new SshSharing();
  const threadId = ThreadId.make("chat");
  const threadEnvironmentId = EnvironmentId.make("agent-machine");
  const session: SshSession = {
    id: "login",
    status: "connected",
    fingerprint: "SHA256:fixture",
    host: {
      id: "saved",
      label: "Server",
      hostname: "host.example",
      port: 22,
      username: "alice",
      auth: "password",
      policy: "auto",
    },
  };
  const command: SshAgentRequest = {
    id: "approval",
    threadId,
    origin: "device",
    action: "execute",
    sessionId: session.id,
    fingerprint: session.fingerprint,
    command: "pwd",
  };
  const listeners = new Set<(event: SshEvent) => void>();
  const emit = (event: SshEvent) => {
    for (const observer of listeners) observer(event);
  };
  const latest: SshReply = { session, history: "alice$ ", historyOffset: 7 };
  const request = vi.fn(async (action: SshAction): Promise<SshReply> => {
    if (action.type === "history") return latest;
    if (action.type === "disconnect")
      emit({ type: "session", session: { ...session, status: "exited" } });
    return {};
  });
  const transport: SshClient = {
    request,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const complete = vi.fn<SshAgentClient["complete"]>().mockResolvedValue(undefined);
  const claim = vi.fn<SshAgentClient["claim"]>().mockResolvedValue(undefined);
  const attach = vi.fn<SshAgentClient["attach"]>().mockResolvedValue(undefined);
  const detach = vi.fn<SshAgentClient["detach"]>().mockResolvedValue(undefined);
  const agent: SshAgentClient = {
    watch: vi.fn(),
    decline: vi.fn(),
    claim,
    complete,
    attach,
    detach,
  };
  const target = {
    threadId,
    threadEnvironmentId,
    session,
    transport,
    agent,
    origin: "device",
    label: "This device",
  };
  const review = (fields: Partial<SshAgentRequest> = {}) =>
    sharing.review({ ...command, ...fields }, threadEnvironmentId);
  return {
    sharing,
    target,
    session,
    review,
    request,
    latest,
    complete,
    claim,
    attach,
    detach,
    emit,
  };
}

describe("mobile SSH approval binding", () => {
  it("revokes on suspension even after the terminal and chat views unmount", async () => {
    const { target, detach } = fixture();
    const unsubscribe = vi.fn();
    const watch = vi.fn((_stop: () => void) => unsubscribe);
    const sharing = new SshSharing(watch);
    await sharing.attach(target);
    const suspend = watch.mock.calls[0]![0];
    suspend();
    expect(detach).toHaveBeenCalledOnce();
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(sharing.current()).toBeNull();
  });
  it("rejects attachment to one-off command sessions", async () => {
    const { sharing, target, attach } = fixture();
    await expect(
      sharing.attach({ ...target, session: { ...target.session, oneOff: true } }),
    ).rejects.toThrow();
    expect(attach).not.toHaveBeenCalled();
  });
  it("binds a command to one session, origin, fingerprint and chat", async () => {
    const { sharing, target, review, request, claim, complete } = fixture();
    await expect(review()).rejects.toThrow();
    await sharing.attach(target);
    for (const change of [
      { origin: "other" },
      { threadId: "other" },
      { sessionId: "other" },
      { fingerprint: "changed" },
      { command: "pwd\nlogout" },
      { command: "-----BEGIN PRIVATE KEY-----" },
    ]) {
      await expect(review(change)).rejects.toThrow();
    }
    const approval = await review();
    await sharing.approve(approval);
    expect(claim).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledWith({ type: "write", sessionId: "login", data: "pwd\r" });
    expect(complete).toHaveBeenCalledOnce();
    expect(complete.mock.calls[0]?.[1]).not.toHaveProperty("output");
    claim.mockRejectedValueOnce(new Error("Already claimed"));
    await expect(sharing.approve(approval)).rejects.toThrow();
    expect(request.mock.calls.filter(([action]) => action.type === "write")).toHaveLength(1);
  });
  it("blocks stale input and changed output after review", async () => {
    const { sharing, target, review, request, latest } = fixture();
    await sharing.attach(target);
    const approval = await review();
    request.mockResolvedValueOnce({ ...latest, historyOffset: 8, history: "Password:" });
    await expect(sharing.approve(approval)).rejects.toThrow();
    request.mockResolvedValueOnce({ ...latest, historyOffset: 8, history: "Password:" });
    await expect(review()).rejects.toThrow();
    request.mockResolvedValueOnce({
      ...latest,
      prompts: [{ id: "pending", sessionId: "login", kind: "password", message: "Password" }],
    });
    await expect(review()).rejects.toThrow();
    expect(request.mock.calls.every(([action]) => action.type === "history")).toBe(true);
  });
  it("manual takeover revokes approval even while the server is consuming it", async () => {
    const { sharing, target, review, request, claim, detach } = fixture();
    await sharing.attach(target);
    claim.mockImplementationOnce(async () => {
      sharing.manualInput("login");
    });
    await expect(sharing.approve(await review())).rejects.toThrow();
    expect(request.mock.calls.every(([action]) => action.type === "history")).toBe(true);
    expect(detach).toHaveBeenCalledOnce();
    expect(sharing.current()).toBeNull();
  });
  it("does not restore access if takeover interrupted a fresh attachment", async () => {
    const { sharing, target, attach, detach } = fixture();
    attach.mockImplementationOnce(async () => {
      sharing.manualInput("login");
    });
    await expect(sharing.attach(target)).rejects.toThrow();
    expect(sharing.current()).toBeNull();
    expect(detach).toHaveBeenCalledOnce();
  });
  it("shares only the displayed, bounded read and refuses private keys", async () => {
    const { sharing, target, review, request, latest, complete } = fixture();
    await sharing.attach(target);
    request.mockResolvedValueOnce({
      ...latest,
      history: "-----BEGIN \x1b[0mOPENSSH PRIVATE KEY-----",
    });
    await expect(review({ action: "read", command: undefined })).rejects.toThrow();
    const snapshot = { ...latest, history: "x".repeat(9000) + "\x1b[0m$ " };
    request.mockResolvedValueOnce(snapshot).mockResolvedValueOnce(snapshot);
    const approval = await review({ action: "read", command: undefined });
    expect(approval.excerpt).toHaveLength(4096);
    await sharing.approve(approval);
    expect(complete.mock.calls[0]?.[1].output).toBe(approval.excerpt);
  });
  it("completes an approved disconnect before revoking the attachment", async () => {
    const { sharing, target, review, complete, detach } = fixture();
    await sharing.attach(target);
    await sharing.approve(await review({ action: "disconnect", command: undefined }));
    expect(complete).toHaveBeenCalledBefore(detach);
    expect(sharing.current()).toBeNull();
  });
});
