import type { SshClient } from "@zerocode/client-runtime/ssh";
import {
  applyTerminalAttachStreamEvent,
  nextTerminalAttachSeedState,
  type TerminalBufferState,
} from "@zerocode/client-runtime/state/terminal";
import type { SshEvent, SshPrompt, SshSession } from "@zerocode/contracts/ssh";

export type SshView = {
  session: SshSession;
  buffer: TerminalBufferState;
  prompt?: SshPrompt;
};

const limit = 128 * 1024;
function append(buffer: TerminalBufferState, id: string, data: string) {
  return applyTerminalAttachStreamEvent(
    buffer,
    { type: "output", threadId: "ssh", terminalId: id, data },
    limit,
  );
}

// Listen before fetching the snapshot. A session can receive prompts or output while its route opens.
export function observeSession(
  client: SshClient,
  id: string,
  render: (view: SshView) => void,
  onError: (error: unknown) => void,
) {
  let closed = false;
  let view: SshView | undefined;
  let offset = 0;
  let loading = false;
  let backlog: SshEvent[] = [];
  let queued = 0;
  const apply = (event: SshEvent) => {
    if (!view || loading) {
      if (event.type === "data") queued += event.data.length;
      backlog.push(event);
      while (queued > limit && backlog.length > 1) {
        const first = backlog.shift();
        if (first?.type === "data") queued -= first.data.length;
      }
      return;
    }
    if (event.type === "data") {
      const end = event.offset ?? offset + event.data.length;
      if (end <= offset) return;
      if (end - event.data.length > offset) {
        void refresh();
        return;
      }
      const data = event.data.slice(offset - (end - event.data.length));
      offset = end;
      view = { ...view, buffer: append(view.buffer, id, data) };
    } else if (event.type === "prompt") {
      view = { ...view, prompt: event.prompt };
    } else {
      view = {
        ...view,
        session: event.session,
        prompt: event.session.status === "exited" ? undefined : view.prompt,
      };
    }
    render(view);
  };
  async function refresh() {
    if (loading || closed) return;
    loading = true;
    try {
      const answer = await client.request({ type: "history", sessionId: id });
      if (closed) return;
      if (answer.session?.id !== id) throw new Error();
      const history = answer.history ?? "";
      offset = answer.historyOffset ?? history.length;
      view = {
        session: answer.session,
        buffer: append(nextTerminalAttachSeedState(), id, history),
        prompt: answer.prompts?.find((p) => p.sessionId === id),
      };
      loading = false;
      render(view);
      const events = backlog;
      queued = 0;
      backlog = [];
      for (const event of events) apply(event);
    } catch (error) {
      if (!closed) onError(error);
    }
  }
  const stop = client.subscribe((event) => {
    const target =
      event.type === "session"
        ? event.session.id
        : event.type === "prompt"
          ? event.prompt.sessionId
          : event.sessionId;
    if (target === id && !closed) apply(event);
  });
  void refresh();
  return () => {
    closed = true;
    stop();
  };
}
