import { createSshAgentClient } from "@zerocode/client-runtime/ssh";
import {
  AuthOrchestrationOperateScope,
  AuthTerminalOperateScope,
  type EnvironmentId,
  type ScopedThreadRef,
} from "@zerocode/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-react";
import { useSyncExternalStore } from "react";
import { connectionAtomRuntime } from "../../connection/runtime";
import { environmentCatalog } from "../../connection/catalog";
import { m } from "../../i18n/messages";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentSession, readEnvironmentScope } from "../../state/session";
import { type SshAttachment, sameLiveSession } from "./sshApproval";
import { reportSshError } from "./useSshWorkspace";

const listeners = new Set<() => void>();
let attached: SshAttachment | null = null;
let release: (() => void) | undefined;
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
function publish(link: SshAttachment | null) {
  attached = link;
  for (const listener of listeners) listener();
}

export function useSshAttachment() {
  return useSyncExternalStore(subscribe, () => attached);
}

export function sshAgentFor(thread: ScopedThreadRef) {
  return createSshAgentClient(connectionAtomRuntime, thread.environmentId, appAtomRegistry);
}

function eligible(environmentId: EnvironmentId) {
  return (
    readEnvironmentScope(environmentId, AuthTerminalOperateScope) &&
    Option.exists(
      AsyncResult.value(appAtomRegistry.get(environmentCatalog.stateAtom(environmentId))),
      (state) => state.phase === "connected",
    )
  );
}

export function currentSshAttachment(link: SshAttachment) {
  return (
    attached === link &&
    eligible(link.thread.environmentId) &&
    readEnvironmentScope(link.thread.environmentId, AuthOrchestrationOperateScope) &&
    (link.origin.environmentId === null || eligible(link.origin.environmentId))
  );
}

export function stopSshAttachment(link: SshAttachment) {
  if (attached !== link) return;
  publish(null);
  release?.();
  release = undefined;
  void link.agent.detach(link.thread.threadId, link.session.id).catch(reportSshError);
}

export function takeSshControl(origin: string, sessionId: string) {
  if (attached?.origin.id === origin && attached.session.id === sessionId)
    stopSshAttachment(attached);
}

export async function attachSsh(link: SshAttachment) {
  if (
    !link.session.fingerprint ||
    link.session.status !== "connected" ||
    link.session.oneOff ||
    attached
  )
    throw new Error(m(msg("Choose a verified session and stop any previous SSH sharing first.")));
  publish(link);
  const end = () => stopSshAttachment(link);
  const permissions = () => {
    if (!currentSshAttachment(link)) end();
  };
  const stop = link.ssh.subscribe((event) => {
    if (
      event.type === "session" &&
      event.session.id === link.session.id &&
      !sameLiveSession(link.session, event.session)
    )
      end();
    if (event.type === "prompt" && event.prompt.sessionId === link.session.id) end();
  });
  const machines = new Set([link.thread.environmentId]);
  if (link.origin.environmentId !== null) machines.add(link.origin.environmentId);
  const disposers = [...machines].flatMap((environmentId) => [
    appAtomRegistry.subscribe(environmentSession.sessionStateAtom(environmentId), permissions),
    appAtomRegistry.subscribe(environmentCatalog.stateAtom(environmentId), permissions),
  ]);
  window.addEventListener("pagehide", end);
  release = () => {
    stop();
    for (const dispose of disposers) dispose();
    window.removeEventListener("pagehide", end);
  };
  try {
    const reply = await link.ssh.request({ type: "sessions" });
    if (
      !currentSshAttachment(link) ||
      !reply.sessions?.some((item) => sameLiveSession(link.session, item)) ||
      reply.prompts?.some((prompt) => prompt.sessionId === link.session.id)
    ) {
      throw new Error(m(msg("Wait for sign-in to complete before attaching this terminal.")));
    }
    await link.agent.attach(link.thread.threadId, link.session, link.origin.id);
    // Manual input during the remote attach must win even if the earlier detach arrived first.
    if (!currentSshAttachment(link)) await link.agent.detach(link.thread.threadId, link.session.id);
  } catch (cause) {
    end();
    throw cause;
  }
}
