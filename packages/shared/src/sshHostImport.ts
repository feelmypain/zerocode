import {
  SshHost,
  type SshCatalog,
  type SshHostCandidate,
  type SshImportHost,
} from "@zerocode/contracts/ssh";
import * as Schema from "effect/Schema";

const isUsername = Schema.is(SshHost.fields.username);
const destination = (host: Pick<SshHost, "hostname" | "username" | "port">) =>
  [host.username, host.hostname.toLowerCase(), host.port].join("/");

export function reviewSshHosts(
  saved: readonly SshHost[],
  candidates: readonly SshHostCandidate[],
  fallback: string,
  excluded: ReadonlySet<number>,
  query: string,
) {
  const defaultUser = fallback.trim();
  const chosen = new Map(saved.map((host) => [destination(host), -1]));
  const selected: SshImportHost[] = [];
  const filter = query.trim().toLowerCase();
  const entries = candidates.map((host, index) => {
    const username = host.username || defaultUser;
    const resolved = { ...host, username };
    const target = destination(resolved);
    const missing = !isUsername(username);
    if (!missing && !excluded.has(index) && !chosen.has(target)) {
      chosen.set(target, index);
      selected.push(resolved);
    }
    const address = host.hostname.includes(":") ? "[" + host.hostname + "]" : host.hostname;
    const endpoint = (missing ? "" : username + "@") + address + ":" + host.port;
    return { index, host, endpoint, missing, target };
  });
  const rows = entries
    .filter(
      ({ host, endpoint }) =>
        !filter ||
        [host.label, endpoint, host.group, host.source].some((value) =>
          value?.toLowerCase().includes(filter),
        ),
    )
    .map(({ target, ...entry }) => {
      const current = chosen.get(target);
      const checked = current === entry.index;
      return {
        ...entry,
        checked,
        duplicate: !checked && current !== undefined,
        disabled: entry.missing || current === -1,
      };
    });
  return {
    rows,
    needsUsername: candidates.some((host) => !host.username),
    selected,
    toggle(index: number) {
      const current = entries[index];
      if (!current || current.missing || chosen.get(current.target) === -1) return excluded;
      const next = new Set(excluded);
      // Unchecking a row must not silently import an alias from a different file.
      for (const other of entries) if (other.target === current.target) next.add(other.index);
      if (chosen.get(current.target) !== index) next.delete(index);
      return next;
    },
  };
}

export function mergeSshHosts(
  current: Pick<SshCatalog, "hosts" | "groups">,
  incoming: readonly SshImportHost[],
  newId: () => string,
) {
  const hosts = [...current.hosts];
  const groups = [...current.groups];
  const byGroup = new Map(groups.map((group) => [group.name.toLowerCase(), group.id]));
  const known = new Set(hosts.map(destination));
  const labels = new Set(hosts.map((host) => host.label.toLowerCase()));
  const nextSuffix = new Map<string, number>();
  for (const host of incoming) {
    const target = destination(host);
    if (known.has(target)) continue;
    known.add(target);
    let groupId: string | undefined;
    if (host.group) {
      const key = host.group.toLowerCase();
      groupId = byGroup.get(key);
      if (!groupId) {
        groupId = newId();
        groups.push({ id: groupId, name: host.group });
        byGroup.set(key, groupId);
      }
    }
    let label = host.label;
    const base = label.toLowerCase();
    let key = base;
    if (labels.has(base)) {
      let number = nextSuffix.get(base) ?? 2;
      do {
        const suffix = " (" + number++ + ")";
        label = host.label.slice(0, 256 - suffix.length).replace(/[\uD800-\uDBFF]$/, "") + suffix;
        key = label.toLowerCase();
      } while (labels.has(key));
      nextSuffix.set(base, number);
    }
    labels.add(key);
    hosts.push({
      id: newId(),
      label,
      hostname: host.hostname,
      port: host.port,
      username: host.username,
      ...(groupId ? { groupId } : {}),
      policy: "auto",
      auth: "password",
    });
  }
  return { hosts, groups };
}
