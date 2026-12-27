import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@zerocode/client-runtime/state/runtime";
import type { DesktopBridge, EnvironmentId } from "@zerocode/contracts";
import {
  DEFAULT_DISCORD_RPC_STATUS,
  type DiscordRpcPresenceContext,
  type DiscordRpcSettings,
  type DiscordRpcStatus,
  type DiscordRpcSyncInput,
  type DiscordRpcTransport,
} from "@zerocode/contracts/discord-rpc";
import { Atom } from "effect/reactivity";
import { msg } from "gt-react";

import { m } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { resolveServerSelfUpdateCapability } from "../versionSkew";
import { readEnvironment, type EnvironmentPresentation } from "./environments";
import { serverEnvironment } from "./server";

export const discordRpcStatusAtom = Atom.make<DiscordRpcStatus>(DEFAULT_DISCORD_RPC_STATUS).pipe(
  Atom.keepAlive,
  Atom.withLabel("discord-rpc:status"),
);

export const discordRpcLiveContextAtom = Atom.make<DiscordRpcPresenceContext | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("discord-rpc:live-context"),
);

type TransportOutcome =
  | { readonly kind: "ok"; readonly status: DiscordRpcStatus }
  | { readonly kind: "interrupted" }
  | { readonly kind: "error"; readonly error: unknown };

type DesktopDiscordRpcBridge = NonNullable<DesktopBridge["discordRpc"]>;

interface DiscordRpcClientTransport {
  readonly kind: DiscordRpcTransport;
  readonly getState: () => Promise<TransportOutcome>;
  readonly sync: (input: DiscordRpcSyncInput) => Promise<TransportOutcome>;
  readonly reconnect: () => Promise<TransportOutcome>;
}

let statusSeq = 0;

function publishStatus(seq: number, status: DiscordRpcStatus): DiscordRpcStatus {
  if (seq === statusSeq) {
    appAtomRegistry.set(discordRpcStatusAtom, status);
  }
  return status;
}

function getDesktopDiscordRpcBridge(): DesktopDiscordRpcBridge | undefined {
  return typeof window === "undefined" ? undefined : window.desktopBridge?.discordRpc;
}

/** A browser on a server that the desktop app runs: only the desktop app's own switch counts. */
export function isDiscordRpcSetByDesktopApp(environment: EnvironmentPresentation | null): boolean {
  return (
    getDesktopDiscordRpcBridge() === undefined &&
    resolveServerSelfUpdateCapability(environment?.serverConfig) === "desktop-managed"
  );
}

function extractDiscordRpcErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  if (typeof error === "string" && error.trim().length > 0) {
    return error;
  }
  return m(msg("Could not update Discord Rich Presence."));
}

async function callDesktopBridge(
  invoke: () => Promise<DiscordRpcStatus>,
): Promise<TransportOutcome> {
  try {
    return { kind: "ok", status: await invoke() };
  } catch (error) {
    return { kind: "error", error };
  }
}

function createDesktopTransport(bridge: DesktopDiscordRpcBridge): DiscordRpcClientTransport {
  return {
    kind: "desktop",
    getState: () => callDesktopBridge(() => bridge.getState()),
    sync: (input) => callDesktopBridge(() => bridge.sync(input)),
    reconnect: () => callDesktopBridge(() => bridge.reconnect()),
  };
}

function createServerTransport(environmentId: EnvironmentId): DiscordRpcClientTransport {
  const runServerCommand = async <Input>(
    command:
      | typeof serverEnvironment.getDiscordRpcState
      | typeof serverEnvironment.syncDiscordRpc
      | typeof serverEnvironment.reconnectDiscordRpc,
    input: Input,
  ): Promise<TransportOutcome> => {
    const result = await runAtomCommand(
      appAtomRegistry,
      command as typeof serverEnvironment.syncDiscordRpc,
      { environmentId, input: input as DiscordRpcSyncInput },
      { reportFailure: false },
    );
    if (result._tag === "Success") {
      return { kind: "ok", status: result.value };
    }
    if (isAtomCommandInterrupted(result)) {
      return { kind: "interrupted" };
    }
    return { kind: "error", error: squashAtomCommandFailure(result) };
  };

  return {
    kind: "server",
    getState: () => runServerCommand(serverEnvironment.getDiscordRpcState, {}),
    sync: (input) => runServerCommand(serverEnvironment.syncDiscordRpc, input),
    reconnect: () => runServerCommand(serverEnvironment.reconnectDiscordRpc, {}),
  };
}

function resolveDiscordRpcTransport(
  primaryEnvironmentId: EnvironmentId | null,
): DiscordRpcClientTransport | null {
  const bridge = getDesktopDiscordRpcBridge();
  if (bridge) {
    return createDesktopTransport(bridge);
  }
  if (primaryEnvironmentId === null) return null;
  const environment = readEnvironment(primaryEnvironmentId);
  return environment?.connection.phase === "connected" && !isDiscordRpcSetByDesktopApp(environment)
    ? createServerTransport(primaryEnvironmentId)
    : null;
}

async function executeTransportCall(
  primaryEnvironmentId: EnvironmentId | null,
  invoke: (transport: DiscordRpcClientTransport) => Promise<TransportOutcome>,
  options?: { readonly suppressErrorWhenDisabled?: boolean },
): Promise<DiscordRpcStatus> {
  const seq = ++statusSeq;
  const transport = resolveDiscordRpcTransport(primaryEnvironmentId);
  if (!transport) {
    return publishStatus(seq, {
      ...DEFAULT_DISCORD_RPC_STATUS,
      transport: "none",
    });
  }

  const outcome = await invoke(transport);
  if (outcome.kind === "ok") {
    return publishStatus(seq, outcome.status);
  }
  if (outcome.kind === "interrupted") {
    return appAtomRegistry.get(discordRpcStatusAtom);
  }

  const reportError = !options?.suppressErrorWhenDisabled;
  return publishStatus(seq, {
    ...DEFAULT_DISCORD_RPC_STATUS,
    connectionState: reportError ? "error" : "disabled",
    transport: transport.kind,
    lastError: reportError ? extractDiscordRpcErrorMessage(outcome.error) : null,
  });
}

/** Subscribes to live status pushes from the Electron main-process Discord IPC bridge. */
export const discordRpcBridgeSubscriptionAtom = Atom.make((get) => {
  const bridge = getDesktopDiscordRpcBridge();
  if (!bridge) return;
  const unsubscribe = bridge.onStateChange((state) => {
    statusSeq += 1;
    appAtomRegistry.set(discordRpcStatusAtom, state);
  });
  get.addFinalizer(unsubscribe);
}).pipe(Atom.withLabel("discord-rpc:bridge-subscription"));

export function setLiveDiscordRpcContext(context: DiscordRpcPresenceContext | null): void {
  appAtomRegistry.set(discordRpcLiveContextAtom, context);
}

export function syncDiscordRpcPresence(
  settings: DiscordRpcSettings,
  context: DiscordRpcPresenceContext,
  primaryEnvironmentId: EnvironmentId | null,
): Promise<DiscordRpcStatus> {
  return executeTransportCall(
    primaryEnvironmentId,
    (transport) => transport.sync({ settings, context }),
    { suppressErrorWhenDisabled: !settings.enabled },
  );
}

export function refreshDiscordRpcState(
  primaryEnvironmentId: EnvironmentId | null,
): Promise<DiscordRpcStatus> {
  return executeTransportCall(primaryEnvironmentId, (transport) => transport.getState());
}

export function reconnectDiscordRpc(
  primaryEnvironmentId: EnvironmentId | null,
): Promise<DiscordRpcStatus> {
  return executeTransportCall(primaryEnvironmentId, (transport) => transport.reconnect());
}

export function __resetDiscordRpcStateForTests(): void {
  statusSeq += 1;
  appAtomRegistry.set(discordRpcStatusAtom, DEFAULT_DISCORD_RPC_STATUS);
  appAtomRegistry.set(discordRpcLiveContextAtom, null);
}
