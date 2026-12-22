// @effect-diagnostics nodeBuiltinImport:off - Node-only SSH workspace shared by the desktop and server.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  containsPrivateKey,
  SshAction,
  SshCatalog,
  SshError,
  type SshEvent,
  type SshKey,
  type SshReply,
} from "@zerocode/contracts/ssh";
import { mergeSshHosts } from "@zerocode/shared/sshHostImport";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { createKey, exportKey, keyPath } from "./workspace/keys.ts";
import { scanSshHosts } from "./workspace/importHosts.ts";
import { scanTermius } from "./workspace/termius.ts";
import {
  fail,
  privateDirectory,
  randomId,
  type SpawnPty,
  isWorkspaceError,
} from "./workspace/native.ts";
import { inspectOpenSsh, securityOptions } from "./workspace/policy.ts";
import { SshTerminal, trustPath } from "./workspace/session.ts";

export function workspaceFailure(cause: unknown) {
  return new SshError({ message: isWorkspaceError(cause) ? cause.message : "SSH request failed." });
}

const StoredCatalog = Schema.Struct({
  hosts: SshCatalog.fields.hosts,
  groups: SshCatalog.fields.groups,
  keys: SshCatalog.fields.keys,
});
type Catalog = typeof StoredCatalog.Type;
const decodeCatalog = Schema.decodeUnknownSync(Schema.fromJsonString(StoredCatalog));
const decodeAction = Schema.decodeUnknownSync(SshAction);

async function loadCatalog(root: string, file: string): Promise<Catalog> {
  await privateDirectory(root);
  try {
    return decodeCatalog(await NodeFSP.readFile(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { hosts: [], groups: [], keys: [] };
    return fail("ZeroCode could not open the saved SSH catalog.");
  }
}

function upsert<A extends { readonly id: string }>(values: readonly A[], item: A) {
  return values.some((value) => value.id === item.id)
    ? values.map((value) => (value.id === item.id ? item : value))
    : [...values, item];
}

function findKey(catalog: Catalog, id: string) {
  return catalog.keys.find((key) => key.id === id) ?? fail("This SSH key is unavailable.");
}

interface WorkspaceOptions {
  directory: string;
  desktop: boolean;
  spawnPty?: SpawnPty;
  discover?: () => Promise<readonly string[]>;
}

interface Viewer {
  listeners: Set<(event: SshEvent) => void>;
  controller: AbortController;
}

export function createSshWorkspace(options: WorkspaceOptions) {
  const root = NodePath.resolve(options.directory, "workspace");
  const file = NodePath.join(root, "catalog.json");
  const viewers = new Map<string, Viewer>();
  const sessions = new Map<string, SshTerminal>();
  const pendingTrust = new Set<string>();
  let disposed = false;
  let loaded: { readonly savedAt: number; readonly catalog: Promise<Catalog> } | undefined;
  let detected: ReturnType<typeof inspectOpenSsh> | undefined;
  const capabilities = () => (detected ??= inspectOpenSsh());
  const readSavedAt = () =>
    NodeFSP.stat(file).then(
      (info) => info.mtimeMs,
      () => 0,
    );
  const catalog = async () => {
    // A data import replaces the file while the desktop app keeps running.
    const savedAt = await readSavedAt();
    if (loaded?.savedAt !== savedAt) loaded = { savedAt, catalog: loadCatalog(root, file) };
    return loaded.catalog;
  };
  let serialized = Promise.resolve();
  const edit = <T>(fn: (catalog: Catalog) => Promise<T>) => {
    const result = serialized.then(async () => fn(await catalog()));
    serialized = result.then(
      () => {},
      () => {},
    );
    return result;
  };
  const save = async (next: Catalog) => {
    const temp = file + "." + randomId();
    try {
      await NodeFSP.writeFile(temp, JSON.stringify(next), { flag: "wx", mode: 0o600 });
      await NodeFSP.rename(temp, file);
      loaded = { savedAt: await readSavedAt(), catalog: Promise.resolve(next) };
    } finally {
      await NodeFSP.rm(temp, { force: true }).catch(() => undefined);
    }
    return next;
  };
  const viewerFor = (owner: string) => {
    if (!owner || disposed) fail("The SSH workspace is closed.");
    const viewer = viewers.get(owner) ?? {
      listeners: new Set<(event: SshEvent) => void>(),
      controller: new AbortController(),
    };
    viewers.set(owner, viewer);
    return viewer;
  };
  const ownSession = (owner: string, id: string) => {
    const terminal = sessions.get(id);
    if (!terminal || terminal.owner !== owner) fail("This SSH session is unavailable.");
    return terminal;
  };
  const forOwner = (owner: string) =>
    [...sessions.values()].filter((session) => session.owner === owner);
  const closeOwner = (owner: string) => {
    const viewer = viewers.get(owner);
    viewers.delete(owner);
    viewer?.listeners.clear();
    viewer?.controller.abort();
    for (const terminal of forOwner(owner)) {
      terminal.close();
      sessions.delete(terminal.session.id);
    }
  };

  const handle = async (owner: string, action: SshAction): Promise<SshReply> => {
    const viewer = viewerFor(owner);
    const signal = viewer.controller.signal;
    if (
      ("host" in action &&
        (containsPrivateKey(action.host.label) || containsPrivateKey(action.host.notes ?? ""))) ||
      ("name" in action && containsPrivateKey(action.name)) ||
      (action.type === "saveGroup" && containsPrivateKey(action.group.name)) ||
      (action.type === "generateKey" && containsPrivateKey(action.comment ?? "")) ||
      (action.type === "connect" && containsPrivateKey(action.command ?? ""))
    )
      fail("Keep private keys in the SSH key importer.");
    switch (action.type) {
      case "sessions": {
        const terminals = forOwner(owner);
        return {
          sessions: terminals.map((terminal) => terminal.session),
          prompts: terminals.flatMap((terminal) => (terminal.prompt ? [terminal.prompt] : [])),
        };
      }
      case "history": {
        const terminal = ownSession(owner, action.sessionId);
        return {
          session: terminal.session,
          prompts: terminal.prompt ? [terminal.prompt] : [],
          ...terminal.history(),
        };
      }
      case "answer":
        ownSession(owner, action.sessionId).answer(action.id, action.value);
        return {};
      case "write":
        ownSession(owner, action.sessionId).write(action.data);
        return {};
      case "resize":
        ownSession(owner, action.sessionId).resize(action.cols, action.rows);
        return {};
      case "disconnect":
        ownSession(owner, action.sessionId).close();
        sessions.delete(action.sessionId);
        return {};
      case "discover":
        return { discovered: (await options.discover?.()) ?? [] };
      case "scanHosts":
        return { preview: await scanSshHosts(signal) };
      case "scanTermius":
        if (!(await capabilities()).termiusImport) fail("Termius is unavailable on this machine.");
        return { preview: await scanTermius(signal) };
      case "forgetTrust": {
        const target = trustPath(root, action);
        if (
          [...sessions.values()].some(
            (t) => t.trustFile === target && t.session.status !== "exited",
          )
        ) {
          fail("Disconnect every session on this server before resetting trust.");
        }
        await NodeFSP.rm(target, { force: true });
        return {};
      }
      case "installKey": {
        const terminal = ownSession(owner, action.sessionId);
        await terminal.installKey(findKey(await catalog(), action.keyId));
        return {};
      }
      case "connect": {
        const host = action.host;
        const [saved, caps] = await Promise.all([catalog(), capabilities()]);
        const key = host.auth === "key" && host.keyId ? findKey(saved, host.keyId) : undefined;
        const policy = securityOptions(host, caps, key);
        if (key) await NodeFSP.access(keyPath(root, key.id));
        signal.throwIfAborted();
        if (forOwner(owner).filter((t) => t.session.status !== "exited").length >= 24) {
          fail("Disconnect an SSH session before opening another.");
        }
        if (
          action.command !== undefined &&
          (!action.command.trim() ||
            action.command.length > 4096 ||
            /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(action.command))
        ) {
          fail("Enter a valid remote command.");
        }
        const terminal = new SshTerminal({
          root,
          owner,
          input: action,
          policy,
          capabilities: caps,
          ...(key ? { keyFingerprint: key.fingerprint } : {}),
          pendingTrust,
          ...(options.spawnPty ? { spawnPty: options.spawnPty } : {}),
          notify: (event) => {
            for (const listener of viewer.listeners) {
              try {
                listener(event);
              } catch {
                viewer.listeners.delete(listener);
              }
            }
          },
          onConnect: () => {
            void edit(async (current) => {
              const profile = current.hosts.find((h) => h.id === host.id);
              if (
                !profile ||
                profile.hostname !== host.hostname ||
                profile.port !== host.port ||
                profile.username !== host.username
              )
                return;
              const lastUsedAt = DateTime.formatIso(DateTime.nowUnsafe());
              await save({ ...current, hosts: upsert(current.hosts, { ...profile, lastUsedAt }) });
            }).catch(() => {});
          },
          onExit: () => {
            const archived = forOwner(owner).filter((t) => t.session.status === "exited");
            for (const stale of archived.slice(0, -12)) sessions.delete(stale.session.id);
          },
        });
        sessions.set(terminal.session.id, terminal);
        void terminal.start();
        return { session: terminal.session };
      }
      case "exportKey": {
        if (!options.desktop) fail("Private key backup is only available on the owning desktop.");
        const key = findKey(await catalog(), action.id);
        const encryptedKey = await exportKey(root, key, action, await capabilities(), signal);
        signal.throwIfAborted();
        return { encryptedKey };
      }
      case "catalog":
        return { catalog: { ...(await catalog()), capabilities: await capabilities() } };
      default:
        return edit(async (current) => {
          const caps = await capabilities();
          signal.throwIfAborted();
          let next: Catalog;
          let key: SshKey | undefined;
          switch (action.type) {
            case "importHosts":
              next = { ...current, ...mergeSshHosts(current, action.hosts, randomId) };
              break;
            case "saveGroup": {
              if (!action.group.name.trim()) fail("Enter a group name.");
              next = { ...current, groups: upsert(current.groups, action.group) };
              break;
            }
            case "deleteGroup": {
              const hosts = current.hosts.map((host) => {
                if (host.groupId !== action.id) return host;
                const { groupId: _, ...ungrouped } = host;
                return ungrouped;
              });
              next = {
                ...current,
                groups: current.groups.filter((g) => g.id !== action.id),
                hosts,
              };
              break;
            }
            case "saveHost": {
              const host = action.host;
              if (!host.label.trim()) fail("Enter a host name.");
              if (host.groupId && !current.groups.some((g) => g.id === host.groupId))
                fail("Choose an existing group.");
              if (host.auth === "key") findKey(current, host.keyId ?? "");
              next = { ...current, hosts: upsert(current.hosts, host) };
              break;
            }
            case "deleteHost":
              next = { ...current, hosts: current.hosts.filter((h) => h.id !== action.id) };
              break;
            case "generateKey":
            case "importKey": {
              if (!options.desktop && action.type === "importKey") {
                fail(
                  "Import keys on this device. To use a key on a ZeroCode machine, generate one there.",
                );
              }
              if (!action.name.trim()) fail("Enter a key name.");
              key = await createKey(root, options.desktop, action, caps, signal);
              next = { ...current, keys: [...current.keys, key] };
              break;
            }
            case "renameKey": {
              if (!action.name.trim()) fail("Enter a key name.");
              key = { ...findKey(current, action.id), name: action.name };
              next = { ...current, keys: upsert(current.keys, key) };
              break;
            }
            case "deleteKey": {
              findKey(current, action.id);
              if (current.hosts.some((host) => host.keyId === action.id)) {
                fail("Choose another key for the hosts using this key before deleting it.");
              }
              next = { ...current, keys: current.keys.filter((k) => k.id !== action.id) };
              break;
            }
          }
          try {
            signal.throwIfAborted();
            await save(next);
          } catch (error) {
            if (key && (action.type === "generateKey" || action.type === "importKey")) {
              await NodeFSP.rm(keyPath(root, key.id), { force: true });
            }
            throw error;
          }
          if (action.type === "deleteKey")
            await NodeFSP.rm(keyPath(root, action.id), { force: true });
          return {
            catalog: { ...next, capabilities: caps },
            ...(key ? { key } : {}),
            ...(action.type === "importHosts"
              ? { imported: next.hosts.length - current.hosts.length }
              : {}),
          };
        });
    }
  };
  return {
    async request(owner: string, action: SshAction): Promise<SshReply> {
      try {
        return await handle(owner, decodeAction(action));
      } catch (error) {
        if (isWorkspaceError(error)) throw error;
        return fail(
          "Could not complete the SSH request. Check the input and this machine’s SSH installation.",
        );
      }
    },
    subscribe(owner: string, listener: (event: SshEvent) => void) {
      const viewer = viewerFor(owner);
      viewer.listeners.add(listener);
      return () => {
        viewer.listeners.delete(listener);
      };
    },
    closeOwner,
    dispose() {
      disposed = true;
      for (const owner of viewers.keys()) closeOwner(owner);
    },
  };
}
