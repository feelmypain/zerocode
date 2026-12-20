import {
  SshError,
  containsPrivateKey,
  type SshAgentAction,
  type SshAgentRequest,
  type SshAgentResult,
  type SshControlProposal,
  type SshProfileProposal,
} from "@zerocode/contracts/ssh";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

export type Proposal =
  | (typeof SshProfileProposal.Type & { readonly action: "profile" })
  | typeof SshControlProposal.Type;
type Binding = Extract<SshAgentAction, { type: "attach" }> & { owner: string };
type Pending = {
  request: SshAgentRequest;
  owner: string;
  claimed: boolean;
  response: Deferred.Deferred<SshAgentResult, SshError>;
};
type Observer = { owner: string; update: (requests: readonly SshAgentRequest[]) => void };

const unavailable = () => new SshError({ message: "This SSH request is no longer available." });
const make = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  // Approval lives only as long as the initiating tool call. No terminal output enters the event store here.
  const bindings = new Map<string, Binding>();
  const initiators = new Map<string, string>();
  const pending = new Map<string, Pending>();
  const observers = new Map<string, Set<Observer>>();
  function announce(threadId: string) {
    const item = pending.get(threadId);
    for (const observer of observers.get(threadId) ?? []) {
      observer.update(item && !item.claimed && item.owner === observer.owner ? [item.request] : []);
    }
  }
  function finish(threadId: string, result: Effect.Effect<SshAgentResult, SshError>) {
    const item = pending.get(threadId);
    if (!item) return;
    pending.delete(threadId);
    Deferred.doneUnsafe(item.response, result);
    announce(threadId);
  }
  function unbind(threadId: string) {
    bindings.delete(threadId);
    if (pending.get(threadId)?.request.sessionId) finish(threadId, Effect.fail(unavailable()));
  }
  // MCP knows the thread, but only the authenticated message transport knows the initiating client.
  const submitted = (threadId: string, owner: string) =>
    Effect.sync(() => {
      const item = pending.get(threadId);
      if (item && !item.request.sessionId && item.owner !== owner)
        finish(threadId, Effect.fail(unavailable()));
      initiators.delete(threadId);
      initiators.set(threadId, owner);
      if (initiators.size > 2048) initiators.delete(initiators.keys().next().value!);
    });
  const revoke = (owner: string) =>
    Effect.sync(() => {
      for (const [threadId, client] of initiators)
        if (client === owner) initiators.delete(threadId);
      for (const [threadId, binding] of bindings) if (binding.owner === owner) unbind(threadId);
      for (const [threadId, item] of pending)
        if (item.owner === owner) finish(threadId, Effect.fail(unavailable()));
      for (const members of observers.values())
        for (const observer of members) if (observer.owner === owner) members.delete(observer);
    });
  const ask = Effect.fn("SshAgentRequests.ask")(function* (threadId: string, proposal: Proposal) {
    const response = yield* Deferred.make<SshAgentResult, SshError>();
    const requestId = yield* random.uuidV4();
    if (pending.has(threadId))
      return yield* new SshError({ message: "Resolve the pending SSH approval first." });
    if (
      Object.values(proposal).some(
        (value) => typeof value === "string" && containsPrivateKey(value),
      )
    )
      return yield* new SshError({ message: "Use the private SSH key importer." });
    if (proposal.action !== "profile") {
      const once = proposal.mode === "once";
      const requiresCommand =
        proposal.action === "execute" || (proposal.action === "connect" && once);
      if (
        (once && !requiresCommand) ||
        (requiresCommand ? !proposal.command?.trim() : proposal.command !== undefined)
      ) {
        return yield* new SshError({
          message: "Supply one non-secret command only for execute or a one-off connection.",
        });
      }
    }
    const action =
      proposal.action === "execute" && proposal.mode === "once" ? "connect" : proposal.action;
    const live = action !== "connect" && action !== "profile";
    const binding = live ? bindings.get(threadId) : undefined;
    if (live && !binding)
      return yield* new SshError({
        message: "Ask the user to attach a running SSH session to this chat first.",
      });
    if (binding && proposal.host)
      return yield* new SshError({
        message:
          "A live action uses the attached session. Omit host or request a one-off connection.",
      });
    const owner = binding?.owner ?? initiators.get(threadId);
    if (!owner)
      return yield* new SshError({
        message: "Start the SSH request from a connected ZeroCode chat.",
      });
    const request: SshAgentRequest = {
      ...proposal,
      action,
      threadId,
      id: requestId,
      ...(binding
        ? { origin: binding.origin, sessionId: binding.sessionId, fingerprint: binding.fingerprint }
        : {}),
    };
    const item = { request, owner, claimed: false, response };
    pending.set(threadId, item);
    announce(threadId);
    return yield* Deferred.await(response).pipe(
      Effect.timeoutOrElse({
        duration: "3 minutes",
        orElse: () => Effect.fail(new SshError({ message: "SSH approval expired." })),
      }),
      Effect.ensuring(
        Effect.sync(() => {
          if (pending.get(threadId) === item) {
            pending.delete(threadId);
            announce(threadId);
          }
        }),
      ),
    );
  });

  const act = Effect.fn("SshAgentRequests.act")(function* (owner: string, action: SshAgentAction) {
    const { threadId } = action;
    const binding = bindings.get(threadId);
    if (action.type === "attach") {
      if (!action.fingerprint)
        return yield* new SshError({ message: "Verify the SSH server identity before attaching." });
      if (binding && binding.owner !== owner)
        return yield* new SshError({
          message: "Another client is sharing its SSH session with this chat.",
        });
      unbind(threadId);
      bindings.set(threadId, { ...action, owner });
      return;
    }
    if (action.type === "detach") {
      if (binding?.owner === owner && binding.sessionId === action.sessionId) unbind(threadId);
      return;
    }
    const item = pending.get(threadId);
    if (!item || item.request.id !== action.id || item.owner !== owner) return yield* unavailable();
    if (action.type === "complete") {
      if (!item.claimed) return yield* unavailable();
      const { message, output } = action.result;
      if (
        containsPrivateKey(message) ||
        (output !== undefined && (item.request.action !== "read" || containsPrivateKey(output)))
      ) {
        finish(threadId, Effect.fail(new SshError({ message: "Terminal output was withheld." })));
        return;
      }
      finish(
        threadId,
        Effect.succeed({
          message,
          ...(output !== undefined ? { output: output.slice(-4096) } : {}),
        }),
      );
      return;
    }
    if (item.claimed) return yield* unavailable();
    if (action.type === "decline") {
      finish(
        threadId,
        Effect.fail(new SshError({ message: "The user declined the SSH request." })),
      );
      return;
    }
    item.claimed = true;
    announce(threadId);
  });
  const watch = (owner: string, threadId: string) =>
    Stream.callback<readonly SshAgentRequest[]>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const members = observers.get(threadId) ?? new Set<Observer>();
          const observer: Observer = { owner, update: (items) => Queue.offerUnsafe(queue, items) };
          members.add(observer);
          observers.set(threadId, members);
          announce(threadId);
          return observer;
        }),
        (observer) =>
          Effect.sync(() => {
            const members = observers.get(threadId);
            members?.delete(observer);
            if (!members?.size) observers.delete(threadId);
          }),
      ),
    );
  return { ask, act, watch, revoke, submitted };
});

export class SshAgentRequests extends Context.Service<
  SshAgentRequests,
  Effect.Success<typeof make>
>()("zerocode/ssh/SshAgentRequests") {}
export const layer = Layer.effect(SshAgentRequests, make);
