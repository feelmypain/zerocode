import type { SshClient } from "./ssh.ts";
import type {
  SshCatalog,
  SshGroup,
  SshHost,
  SshSession,
  SshPrompt,
  SshEvent,
  SshReply,
} from "@zerocode/contracts/ssh";

export function sshAddress(host: Pick<SshHost, "hostname" | "port" | "username">) {
  const name = host.hostname.includes(":") ? `[${host.hostname}]` : host.hostname;
  return `${host.username}@${name}:${host.port}`;
}

export function groupSshHosts(catalog: Pick<SshCatalog, "hosts" | "groups">, search: string) {
  const query = search.trim().toLocaleLowerCase();
  const grouped = new Map<string | undefined, { group?: SshGroup | undefined; hosts: SshHost[] }>();
  const matchingGroups = new Set<string>();
  for (const group of catalog.groups) {
    grouped.set(group.id, { group, hosts: [] });
    if (query && group.name.toLocaleLowerCase().includes(query)) matchingGroups.add(group.id);
  }
  const ungrouped = { group: undefined, hosts: [] as SshHost[] };
  grouped.set(undefined, ungrouped);
  for (const host of catalog.hosts) {
    const section = grouped.get(host.groupId) ?? ungrouped;
    if (
      query &&
      !(host.groupId && matchingGroups.has(host.groupId)) &&
      !host.label.toLocaleLowerCase().includes(query) &&
      !host.notes?.toLocaleLowerCase().includes(query) &&
      !sshAddress(host).toLocaleLowerCase().includes(query)
    )
      continue;
    section.hosts.push(host);
  }
  for (const section of grouped.values()) {
    if (section.hosts.length < 2) continue;
    section.hosts.sort(
      (a, b) =>
        Number(Boolean(b.favorite)) - Number(Boolean(a.favorite)) ||
        (b.lastUsedAt ?? "").localeCompare(a.lastUsedAt ?? "") ||
        a.label.localeCompare(b.label),
    );
  }
  return [...grouped.values()].filter((section) => !query || section.hosts.length > 0);
}

export function advanceSshSession(previous: SshSession | undefined, session: SshSession) {
  // Snapshots and connect replies can arrive behind the same session's live events.
  if (
    previous?.status === "exited" ||
    (previous?.status === "connected" && session.status === "connecting")
  )
    return previous;
  return session;
}

export function upsertSshSession(sessions: readonly SshSession[], session: SshSession, limit = 12) {
  const previous = sessions.find((item) => item.id === session.id);
  if (advanceSshSession(previous, session) === previous) return sessions;
  const updated = previous
    ? sessions.map((item) => (item.id === session.id ? session : item))
    : [...sessions, session];
  if (session.status !== "exited") return updated;
  const oldest = updated.filter((item) => item.status === "exited").slice(0, -limit);
  return oldest.length ? updated.filter((item) => !oldest.includes(item)) : updated;
}

export function freshSshOutput(end: number, data: string, offset?: number) {
  if (offset === undefined) return { data, end: end + data.length };
  if (offset <= end) return { data: "", end };
  if (offset - data.length > end) return null;
  return { data: data.slice(end - offset), end: offset };
}

// Listen before reading history. Never discard a status or prompt to make room for terminal text.
export function followSshTerminal(
  client: SshClient,
  id: string,
  sink: {
    loading?: () => void;
    resetAndWrite: (history: string, reply: SshReply) => void;
    write: (data: string) => void;
    control?: (event: Exclude<SshEvent, { type: "data" }>) => void;
    fail: (error: unknown) => void;
  },
) {
  let phase: "loading" | "live" | "closed" = "loading";
  let end = 0;
  let buffered = 0;
  let output: Extract<SshEvent, { type: "data" }>[] = [];
  let status: SshSession | undefined;
  let prompt: SshPrompt | undefined;
  function receive(event: SshEvent) {
    if (phase === "closed") return;
    if (event.type === "session") {
      if (event.session.id !== id) return;
      if (phase === "loading") status = advanceSshSession(status, event.session);
      else sink.control?.(event);
      return;
    }
    if (event.type === "prompt") {
      if (event.prompt.sessionId !== id) return;
      if (phase === "loading") prompt = event.prompt;
      else sink.control?.(event);
      return;
    }
    if (event.sessionId !== id) return;
    if (phase === "loading") {
      buffered += event.data.length;
      if (buffered > 262144 || output.length >= 1024) {
        output = [];
        buffered = event.data.length;
      }
      output.push(event);
      return;
    }
    const next = freshSshOutput(end, event.data, event.offset);
    if (!next) {
      void refresh();
      return;
    }
    end = next.end;
    if (next.data) sink.write(next.data);
  }
  const finish = (reply: SshReply) => {
    if (phase === "closed") return;
    const history = reply.history ?? "";
    end = reply.historyOffset ?? history.length;
    const session = status ? advanceSshSession(reply.session, status) : reply.session;
    sink.resetAndWrite(history, {
      ...reply,
      session,
      prompts: session?.status === "exited" ? [] : prompt ? [prompt] : reply.prompts,
    });
    phase = "live";
    status = undefined;
    prompt = undefined;
    const incoming = output;
    buffered = 0;
    output = [];
    for (const event of incoming) receive(event);
  };
  function close() {
    if (phase === "closed") return;
    phase = "closed";
    output = [];
    stop();
  }
  async function refresh() {
    phase = "loading";
    try {
      sink.loading?.();
      finish(await client.request({ type: "history", sessionId: id }));
    } catch (error) {
      if (isClosed()) return;
      close();
      sink.fail(error);
    }
  }
  const isClosed = () => phase === "closed";
  const stop = client.subscribe(receive);
  void refresh();
  return close;
}
