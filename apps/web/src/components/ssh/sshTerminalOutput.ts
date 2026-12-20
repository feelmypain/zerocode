import type { SshClient } from "@zerocode/client-runtime/ssh";
import type { SshEvent } from "@zerocode/contracts/ssh";
import { followSshTerminal } from "@zerocode/client-runtime/ssh-state";

type Output = Extract<SshEvent, { type: "data" }>;

export function streamSshTerminal(
  client: SshClient,
  sessionId: string,
  outputs: Set<(event: Output) => void>,
  sink: {
    loading?: () => void;
    resetAndWrite: (history: string) => void;
    write: (data: string) => void;
    fail: (cause: unknown) => void;
  },
) {
  return followSshTerminal(
    {
      request: (action) => client.request(action),
      subscribe: (receive) => {
        outputs.add(receive);
        return () => outputs.delete(receive);
      },
    },
    sessionId,
    sink,
  );
}
