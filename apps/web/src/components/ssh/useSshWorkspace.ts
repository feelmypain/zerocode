import { createRemoteSshClient, type SshClient } from "@zerocode/client-runtime/ssh";
import { AuthTerminalOperateScope, type EnvironmentId } from "@zerocode/contracts";
import {
  containsPrivateKey,
  type SshAction,
  type SshCatalog,
  type SshEvent,
  type SshPrompt,
  type SshSession,
} from "@zerocode/contracts/ssh";
import * as Option from "effect/Option";
import { msg, useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";
import { connectionAtomRuntime } from "../../connection/runtime";
import { m } from "../../i18n/messages";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentsWithScope, usePreparedConnection } from "../../state/session";
import { toastManager } from "../ui/toast";
import { DEVICE_ORIGIN, upsertSshSession } from "./sshWorkspace.logic";

export interface SshOrigin {
  readonly id: string;
  readonly environmentId: EnvironmentId | null;
  readonly label: string;
  readonly unavailable: string | null;
}

export function useSshOrigins(preferred?: string) {
  const gt = useGT();
  const { environments, isReady } = useEnvironments();
  const allowed = useEnvironmentsWithScope(environments, AuthTerminalOperateScope);
  const origins: SshOrigin[] = [];
  if (window.desktopBridge?.sshRequest) {
    origins.push({
      id: DEVICE_ORIGIN,
      environmentId: null,
      label: gt("This computer"),
      unavailable: null,
    });
  }
  for (const environment of environments) {
    const { environmentId, label, connection, serverConfig } = environment;
    origins.push({
      id: environmentId,
      environmentId,
      label: gt("Via {machine}", { machine: label }),
      unavailable:
        connection.phase !== "connected"
          ? gt("Reconnect this machine to use its network and keys.")
          : !serverConfig?.sshWorkspace
            ? gt("Update ZeroCode on this machine to use SSH hosts.")
            : !allowed.has(environmentId)
              ? gt("This connection needs permission to operate terminals.")
              : null,
    });
  }
  const [picked, setPicked] = useState(preferred);
  const active =
    picked === undefined
      ? (origins.find((origin) => !origin.unavailable) ?? origins[0])
      : origins.find((origin) => origin.id === picked);
  // Pin the chosen origin even if it goes offline or the environment list is reordered.
  if (!picked && active && !active.unavailable) setPicked(active.id);
  return { origins, active, isReady, setPicked };
}

export function useSshTransport(origin: SshOrigin) {
  const gt = useGT();
  const connection = Option.getOrNull(usePreparedConnection(origin.environmentId));
  if (origin.environmentId === null) return gt("Desktop app");
  if (!connection) return gt("Unknown");
  if (connection.target._tag === "RelayConnectionTarget") return gt("ZeroCode Connect");
  if (connection.target._tag === "SshConnectionTarget") return gt("SSH tunnel");
  return connection.socketUrl.startsWith("wss:")
    ? gt("Secure WebSocket (WSS)")
    : gt("WebSocket (WS)");
}

export function sshError(error: unknown) {
  const message = error instanceof Error ? error.message : "";
  return message && message.length <= 640 && !containsPrivateKey(message)
    ? message
    : m(msg("SSH could not complete this request. Check the connection and try again."));
}

export function reportSshError(error: unknown) {
  toastManager.add({ type: "error", title: sshError(error), data: { hideCopyButton: true } });
}

function openSshClient(origin: SshOrigin): SshClient {
  if (origin.environmentId !== null)
    return createRemoteSshClient(connectionAtomRuntime, origin.environmentId, appAtomRegistry);
  const bridge = window.desktopBridge;
  if (!bridge?.sshRequest || !bridge.onSshEvent)
    throw new Error(m(msg("Update the desktop app to use direct SSH.")));
  return {
    request: (action) => bridge.sshRequest(action),
    subscribe: (listener) => bridge.onSshEvent(listener),
  };
}

export function useSshWorkspace(origin: SshOrigin) {
  const [catalog, setCatalog] = useState<SshCatalog | null>(null);
  const [sessions, setSessions] = useState<readonly SshSession[]>([]);
  const [prompts, setPrompts] = useState<readonly SshPrompt[]>([]);
  const [failure, setFailure] = useState<string | null>(null);
  const [client, setClient] = useState(() => openSshClient(origin));
  const [outputs] = useState(() => new Set<(event: Extract<SshEvent, { type: "data" }>) => void>());
  const catalogSequence = useRef(0);

  // oxlint-disable-next-line zerocode/no-unreasoned-state-sync -- one owner-only event stream and snapshot per selected SSH origin
  useEffect(() => {
    let disposed = false;
    const pending: SshEvent[] = [];
    let loading = true;
    const receive = (event: SshEvent) => {
      if (event.type === "data") {
        for (const listener of outputs) listener(event);
      } else if (loading) {
        pending.push(event);
      } else if (event.type === "session") {
        setSessions((current) => upsertSshSession(current, event.session));
        if (event.session.status === "connected") {
          const used = event.session.host;
          const lastUsedAt = new Date().toISOString();
          setCatalog(
            (current) =>
              current && {
                ...current,
                hosts: current.hosts.map((host) =>
                  host.id === used.id &&
                  host.hostname === used.hostname &&
                  host.username === used.username &&
                  host.port === used.port
                    ? { ...host, lastUsedAt }
                    : host,
                ),
              },
          );
        }
        if (event.session.status === "exited") {
          setPrompts((current) =>
            current.filter((prompt) => prompt.sessionId !== event.session.id),
          );
        }
      } else {
        setPrompts((current) =>
          current.some((prompt) => prompt.id === event.prompt.id)
            ? current
            : [...current, event.prompt],
        );
      }
    };
    const stop = client.subscribe(receive);
    const sequence = ++catalogSequence.current;
    void Promise.all([client.request({ type: "catalog" }), client.request({ type: "sessions" })])
      .then(([catalogReply, live]) => {
        if (disposed || sequence !== catalogSequence.current) return;
        if (!catalogReply.catalog)
          throw new Error(m(msg("SSH hosts are unavailable on this machine.")));
        setCatalog(catalogReply.catalog);
        setSessions(live.sessions ?? []);
        setPrompts(live.prompts ?? []);
        loading = false;
        for (const event of pending) receive(event);
        pending.length = 0;
        setFailure(null);
      })
      .catch((error) => {
        if (!disposed) {
          loading = false;
          setFailure(sshError(error));
        }
      });
    return () => {
      disposed = true;
      stop();
    };
  }, [client, outputs]);

  const refresh = async () => {
    const sequence = ++catalogSequence.current;
    const result = await client.request({ type: "catalog" });
    if (sequence === catalogSequence.current && result.catalog) setCatalog(result.catalog);
  };
  const change = async (action: SshAction) => {
    const reply = await client.request(action);
    if (reply.catalog) {
      catalogSequence.current++;
      setCatalog(reply.catalog);
    } else await refresh().catch(reportSshError);
    return reply;
  };
  const connect = async (host: SshSession["host"], command?: string) => {
    const reply = await client.request({
      type: "connect",
      host,
      cols: 100,
      rows: 30,
      ...(command ? { command } : {}),
    });
    if (!reply.session) throw new Error(m(msg("No SSH session was opened.")));
    const session = reply.session;
    setSessions((current) => upsertSshSession(current, session));
    return session;
  };
  const answer = async (prompt: SshPrompt, value: string | null) => {
    try {
      await client.request({ type: "answer", id: prompt.id, sessionId: prompt.sessionId, value });
    } catch {
      // A timed-out installation prompt can disappear while the original login stays connected.
      const current = await client.request({ type: "sessions" });
      if (current.prompts?.some((item) => item.id === prompt.id))
        throw new Error(
          m(msg("The prompt could not be answered. Check your connection and try again.")),
        );
    }
    setPrompts((current) => current.filter((item) => item.id !== prompt.id));
  };
  const dismiss = (sessionId: string) => {
    setSessions((current) =>
      current.filter((session) => session.id !== sessionId || session.status !== "exited"),
    );
    // Explicit disconnect already removes the remote record. Discarding an archived tab is idempotent.
    void client.request({ type: "disconnect", sessionId }).catch(() => undefined);
  };

  return {
    origin,
    ssh: client,
    catalog,
    sessions,
    prompts,
    outputs,
    failure,
    retry: () => {
      setFailure(null);
      setClient(openSshClient(origin));
    },
    change,
    dismiss,
    connect,
    answer,
    refresh,
  };
}

export type SshWorkspace = ReturnType<typeof useSshWorkspace> & { catalog: SshCatalog };
