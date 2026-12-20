import type { SshAgentClient, SshClient } from "@zerocode/client-runtime/ssh";
import type { EnvironmentId, ThreadId } from "@zerocode/contracts";
import { containsPrivateKey, type SshAgentRequest, type SshSession } from "@zerocode/contracts/ssh";

export type Attachment = {
  threadId: ThreadId;
  threadEnvironmentId: EnvironmentId;
  session: SshSession;
  transport: SshClient;
  origin: string;
  label: string;
  agent: SshAgentClient;
};
type Approval = {
  target: Attachment;
  request: SshAgentRequest;
  offset?: number;
  excerpt: string;
};

function matches(target: Attachment, session?: SshSession) {
  return (
    session?.id === target.session.id &&
    session?.status === "connected" &&
    !session.oneOff &&
    !!session.fingerprint &&
    session.fingerprint === target.session.fingerprint &&
    session.host.hostname === target.session.host.hostname &&
    session.host.port === target.session.host.port &&
    session.host.username === target.session.host.username
  );
}

export function previewText(history: string) {
  const plain = history
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/[\p{Cc}\p{Cf}]/gu, (ch) => (ch === "\n" || ch === "\t" ? ch : " "));
  if (containsPrivateKey(plain) || /-----END [A-Z0-9 ]*PRIVATE KEY-----/.test(plain))
    throw new Error();
  return plain.slice(-4096);
}

export class SshSharing {
  readonly #onSuspend?: (stopSharing: () => void) => () => void;
  constructor(onSuspend?: (stopSharing: () => void) => () => void) {
    this.#onSuspend = onSuspend;
  }
  #attachment: Attachment | null = null;
  #pending?: Attachment;
  #disconnecting?: Attachment;
  #revision = 0;
  #stop: (() => void) | undefined;
  readonly #listeners = new Set<() => void>();
  current = () => this.#attachment;
  subscribe = (notify: () => void) => {
    this.#listeners.add(notify);
    return () => {
      this.#listeners.delete(notify);
    };
  };
  #publish(target: Attachment | null) {
    this.#attachment = target;
    for (const notify of this.#listeners) notify();
  }
  async attach(target: Attachment) {
    if (!matches(target, target.session) || this.#attachment || this.#pending) throw new Error();
    const revision = ++this.#revision;
    const { agent, threadId, session, origin, transport } = target;
    this.#pending = target;
    const stopSuspension = this.#onSuspend?.(() => this.detach());
    try {
      await agent.attach(threadId, session, origin);
      const latest = await transport.request({ type: "history", sessionId: session.id });
      if (revision !== this.#revision || !matches(target, latest.session) || latest.prompts?.length)
        throw new Error();
      const stopSession = transport.subscribe((event) => {
        if (this.#disconnecting === target) return;
        if (
          (event.type === "session" &&
            event.session.id === session.id &&
            !matches(target, event.session)) ||
          (event.type === "prompt" && event.prompt.sessionId === session.id)
        )
          this.detach();
      });
      this.#stop = () => {
        stopSuspension?.();
        stopSession();
      };
      this.#publish(target);
    } catch (error) {
      stopSuspension?.();
      await agent.detach(threadId, session.id).catch(() => {});
      throw error;
    } finally {
      this.#pending = undefined;
    }
  }
  manualInput(sessionId: string) {
    if (this.#attachment?.session.id === sessionId || this.#pending?.session.id === sessionId)
      this.detach();
  }
  detach() {
    ++this.#revision;
    const target = this.#attachment;
    if (!target) return;
    this.#stop?.();
    this.#stop = undefined;
    this.#publish(null);
    void target.agent.detach(target.threadId, target.session.id).catch(() => {});
  }
  async review(request: SshAgentRequest, environmentId: EnvironmentId): Promise<Approval> {
    const target = this.#attachment;
    if (
      !target ||
      target.threadId !== request.threadId ||
      target.threadEnvironmentId !== environmentId ||
      target.origin !== request.origin ||
      target.session.id !== request.sessionId ||
      target.session.fingerprint !== request.fingerprint ||
      request.action === "profile" ||
      request.action === "connect" ||
      request.mode === "once"
    )
      throw new Error();
    if (
      request.action === "execute" &&
      (!request.command ||
        /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(request.command) ||
        containsPrivateKey(request.command))
    )
      throw new Error();
    const latest = await target.transport.request({
      type: "history",
      sessionId: target.session.id,
    });
    if (target !== this.#attachment || !matches(target, latest.session) || latest.prompts?.length)
      throw new Error();
    const excerpt =
      request.action === "read" || request.action === "execute"
        ? previewText(latest.history ?? "")
        : "";
    if (
      request.action === "execute" &&
      (!excerpt.trim() ||
        /\b(?:password|passphrase|verification code|one.time code|pin|otp|token)\b[^\n]*[?:]\s*$/iu.test(
          excerpt,
        ))
    )
      throw new Error();
    return { target, request, offset: latest.historyOffset, excerpt };
  }
  async approve(approval: Approval) {
    const { target, request } = approval;
    if (this.#attachment !== target) throw new Error();
    const { agent, transport } = target;
    const report = (message: string, output?: string) =>
      agent.complete(request, output === undefined ? { message } : { message, output });
    await agent.claim(request);
    try {
      const verified = await this.review(request, target.threadEnvironmentId);
      if (
        this.#attachment !== target ||
        ((request.action === "read" || request.action === "execute") &&
          verified.offset !== approval.offset) ||
        verified.excerpt !== approval.excerpt
      )
        throw new Error();
      const sessionId = target.session.id;
      if (request.action === "execute" || request.action === "interrupt") {
        const data = request.action === "interrupt" ? "\x03" : request.command + "\r";
        await transport.request({ type: "write", sessionId, data });
        await report(
          "Approved input sent. Exit status unknown. Request a separate read to see output.",
        );
      } else if (request.action === "disconnect") {
        this.#disconnecting = target;
        try {
          await transport.request({ type: "disconnect", sessionId });
          await report("SSH disconnected.");
        } finally {
          this.#disconnecting = undefined;
          if (this.#attachment === target) this.detach();
        }
      } else if (request.action === "read") {
        await report("User-approved terminal excerpt.", approval.excerpt);
      } else {
        await report("SSH connected.");
      }
    } catch (error) {
      await report("Request unavailable or session changed. No output shared.").catch(() => {});
      throw error;
    }
  }
}

export function reportConnection(
  transport: SshClient,
  session: SshSession,
  agent: SshAgentClient,
  request: SshAgentRequest,
) {
  let done = false;
  const finish = (message: string) => {
    if (done) return;
    done = true;
    stop();
    clearTimeout(timer);
    void agent.complete(request, { message }).catch(() => {});
  };
  const update = (next: SshSession) => {
    if (next.id !== session.id) return;
    if (next.status === "connected")
      finish(
        request.command
          ? "SSH command started. No output shared."
          : "SSH connected. No terminal access granted.",
      );
    else if (next.status === "exited") finish("SSH session ended. No output shared.");
  };
  const timer = setTimeout(() => finish("SSH connection not confirmed."), 120_000);
  const stop = transport.subscribe((event) => {
    if (event.type === "session") update(event.session);
  });
  update(session);
  void transport
    .request({ type: "sessions" })
    .then((reply) => {
      const current = reply.sessions?.find((s) => s.id === session.id);
      if (current) update(current);
    })
    .catch(() => finish("SSH connection not confirmed."));
}
