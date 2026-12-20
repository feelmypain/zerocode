import { type EnvironmentId, WS_METHODS } from "@zerocode/contracts";
import type {
  SshAction,
  SshEvent,
  SshReply,
  SshAgentAction,
  SshAgentRequest,
  SshAgentResult,
  SshSession,
} from "@zerocode/contracts/ssh";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { Atom, type AtomRegistry } from "effect/reactivity";
import type { EnvironmentRegistry } from "./connection/registry.ts";
import { subscribe } from "./rpc/client.ts";
import {
  createEnvironmentRpcCommand,
  followStreamInEnvironment,
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommand,
} from "./state/runtime.ts";

export interface SshClient {
  request(action: SshAction): Promise<SshReply>;
  subscribe(listener: (event: SshEvent) => void): () => void;
}

function bindSshClient<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  environmentId: EnvironmentId,
  registry: AtomRegistry.AtomRegistry,
) {
  async function send<A, B, F>(
    command: AtomCommand<{ environmentId: EnvironmentId; input: { action: A } }, B, F>,
    action: A,
  ) {
    // Credential answers must never be attached to a command failure report.
    const result = await runAtomCommand(
      registry,
      command,
      { environmentId, input: { action } },
      { reportFailure: false, reportDefect: false },
    );
    if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    return result.value;
  }
  function listen<A, F>(
    stream: Stream.Stream<A, F, EnvironmentRegistry>,
    listener: (event: A) => void,
  ) {
    const atom = runtime
      .atom(Stream.runForEach(stream, (event) => Effect.sync(() => listener(event))))
      .pipe(Atom.setIdleTTL(0));
    return registry.mount(atom);
  }
  return { send, listen };
}

export function createRemoteSshClient<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  environmentId: EnvironmentId,
  registry: AtomRegistry.AtomRegistry,
): SshClient {
  const { send, listen } = bindSshClient(runtime, environmentId, registry);
  const command = createEnvironmentRpcCommand(runtime, {
    label: "ssh.request",
    tag: WS_METHODS.sshRequest,
  });
  return {
    request: (action) => send(command, action),
    subscribe: (listener) =>
      listen(
        followStreamInEnvironment(environmentId, subscribe(WS_METHODS.sshEvents, {})),
        listener,
      ),
  };
}

export function createSshAgentClient<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  environmentId: EnvironmentId,
  registry: AtomRegistry.AtomRegistry,
) {
  const { send, listen } = bindSshClient(runtime, environmentId, registry);
  const command = createEnvironmentRpcCommand(runtime, {
    label: "ssh.agent",
    tag: WS_METHODS.sshAgent,
  });
  const submit = (action: SshAgentAction) => send(command, action);
  return {
    watch: (threadId: string, listener: (requests: readonly SshAgentRequest[]) => void) =>
      listen(
        followStreamInEnvironment(environmentId, subscribe(WS_METHODS.sshWatch, { threadId })),
        listener,
      ),
    attach: (threadId: string, session: SshSession, origin: string) =>
      submit({
        type: "attach",
        threadId,
        origin,
        sessionId: session.id,
        fingerprint: session.fingerprint,
      }),
    detach: (threadId: string, sessionId: string) =>
      submit({ type: "detach", threadId, sessionId }),
    decline: ({ threadId, id }: SshAgentRequest) => submit({ type: "decline", threadId, id }),
    claim: ({ threadId, id }: SshAgentRequest) => submit({ type: "claim", threadId, id }),
    complete: ({ threadId, id }: SshAgentRequest, result: SshAgentResult) =>
      submit({ type: "complete", threadId, id, result }),
  };
}

export type SshAgentClient = ReturnType<typeof createSshAgentClient>;
