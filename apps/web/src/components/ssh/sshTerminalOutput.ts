import type { SshClient } from "@zerocode/client-runtime/ssh";
import type { SshEvent } from "@zerocode/contracts/ssh";
import { freshSshOutput } from "./sshWorkspace.logic";

type Output = Extract<SshEvent, { type: "data" }>;

export function streamSshTerminal(
  client: SshClient,
  sessionId: string,
  outputs: Set<(event: Output) => void>,
  sink: {
    resetAndWrite: (history: string) => void;
    write: (data: string) => void;
    fail: (cause: unknown) => void;
  },
) {
  let closed = false;
  let end = 0;
  let loading = false;
  let pending: Output[] = [];
  let buffered = 0;
  const snapshot = async () => {
    loading = true;
    const reply = await client.request({ type: "history", sessionId });
    if (closed) return;
    const history = reply.history ?? "";
    sink.resetAndWrite(history);
    end = reply.historyOffset ?? history.length;
    loading = false;
    const incoming = pending;
    pending = [];
    buffered = 0;
    for (const event of incoming) receive(event);
  };
  const recover = () => {
    void snapshot().catch((cause) => {
      if (closed) return;
      loading = false;
      pending = [];
      buffered = 0;
      sink.fail(cause);
    });
  };
  const receive = (event: Output) => {
    if (closed || event.sessionId !== sessionId) return;
    if (loading) {
      buffered += event.data.length;
      // Retain a bounded tail. If coverage is lost the offset check triggers a fresh snapshot.
      if (buffered > 262144 || pending.length >= 1024) {
        pending = [];
        buffered = event.data.length;
      }
      pending.push(event);
      return;
    }
    const next = freshSshOutput(end, event.data, event.offset);
    if (!next) {
      recover();
      return;
    }
    end = next.end;
    if (next.data) sink.write(next.data);
  };
  outputs.add(receive);
  recover();
  return () => {
    closed = true;
    outputs.delete(receive);
  };
}
