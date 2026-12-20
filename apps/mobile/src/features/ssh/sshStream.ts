import type { SshClient } from "@zerocode/client-runtime/ssh";
import {
  applyTerminalAttachStreamEvent,
  nextTerminalAttachSeedState,
  type TerminalBufferState,
} from "@zerocode/client-runtime/state/terminal";
import { advanceSshSession, followSshTerminal } from "@zerocode/client-runtime/ssh-state";
import type { SshPrompt, SshSession } from "@zerocode/contracts/ssh";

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

export function observeSession(
  client: SshClient,
  id: string,
  render: (view: SshView) => void,
  onError: (error: unknown) => void,
  loading: () => void,
) {
  let view: SshView | undefined;
  return followSshTerminal(client, id, {
    loading,
    resetAndWrite(history, reply) {
      if (reply.session?.id !== id) throw new Error();
      const session = advanceSshSession(view?.session, reply.session);
      view = {
        session,
        buffer: append(nextTerminalAttachSeedState(), id, history),
        prompt:
          session.status === "exited" ? undefined : reply.prompts?.find((p) => p.sessionId === id),
      };
      render(view);
    },
    write(data) {
      if (!view) return;
      view = { ...view, buffer: append(view.buffer, id, data) };
      render(view);
    },
    control(event) {
      if (!view || view.session.status === "exited") return;
      if (event.type === "prompt") view = { ...view, prompt: event.prompt };
      else {
        const session = advanceSshSession(view.session, event.session);
        view = { ...view, session, prompt: session.status === "exited" ? undefined : view.prompt };
      }
      render(view);
    },
    fail: onError,
  });
}
