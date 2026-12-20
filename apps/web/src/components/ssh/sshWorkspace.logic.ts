import {
  containsPrivateKey,
  isSshHybridExchange,
  isSshHybridKey,
  parseSshDestination,
  SshHost,
  type SshCatalog,
} from "@zerocode/contracts/ssh";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";
import { m, type MessageResolver } from "../../i18n/messages";

const isSshHost = Schema.is(SshHost);
export const DEVICE_ORIGIN = ":device";

export {
  sshAddress,
  groupSshHosts,
  upsertSshSession,
  freshSshOutput,
} from "@zerocode/client-runtime/ssh-state";

export type HostDraft = Pick<
  SshHost,
  | "id"
  | "hostname"
  | "label"
  | "username"
  | "notes"
  | "favorite"
  | "production"
  | "policy"
  | "cipher"
  | "kex"
  | "groupId"
  | "auth"
  | "keyId"
  | "lastUsedAt"
> & { readonly port: string };

export function resolveAddress(draft: HostDraft): HostDraft {
  const target = parseSshDestination(draft.hostname);
  if (!target) return draft;
  return {
    ...draft,
    hostname: target.hostname,
    username: target.username ?? draft.username,
    port: target.port === undefined ? draft.port : String(target.port),
  };
}

export function checkSshHost(draft: HostDraft, catalog: SshCatalog, resolve: MessageResolver = m) {
  const fields = resolveAddress(draft);
  const capabilities = catalog.capabilities;
  const host: SshHost = {
    ...fields,
    hostname: fields.hostname.trim(),
    username: fields.username.trim(),
    label: fields.label.trim() || fields.hostname.trim(),
    port: Number(fields.port || 22),
    keyId: fields.auth === "key" ? fields.keyId : undefined,
    kex: fields.policy === "custom" ? fields.kex : undefined,
    cipher: fields.policy === "custom" ? fields.cipher : undefined,
  };
  if (!parseSshDestination(fields.hostname) || !host.username) {
    return resolve(msg("Enter a server address and the username you use on that server."));
  }
  if (!/^\d{1,5}$/.test(fields.port || "22") || host.port < 1 || host.port > 65535) {
    return resolve(msg("SSH port must be between 1 and 65535."));
  }
  if (!isSshHost(host)) {
    return resolve(
      msg("Check the username and address. You can paste user@host or ssh -p 2222 user@host."),
    );
  }
  if (containsPrivateKey(host.notes ?? "") || containsPrivateKey(host.label)) {
    return resolve(msg("Remove the private key from the host details. Use Import key instead."));
  }
  if (host.groupId && !catalog.groups.some((group) => group.id === host.groupId)) {
    return resolve(msg("This group no longer exists. Choose another group."));
  }
  const key = catalog.keys.find((item) => item.id === host.keyId);
  if (host.auth === "key" && !key) return resolve(msg("Choose a key on this machine."));
  if (host.auth === "auto" && !capabilities.agent)
    return resolve(
      msg("The SSH agent is unavailable on this machine. Choose another sign-in method."),
    );
  if (
    (host.policy === "require-pq" || host.policy === "strict-hybrid") &&
    !capabilities.kex.some(isSshHybridExchange)
  ) {
    return resolve(msg("This SSH client does not support a hybrid key exchange."));
  }
  if (
    host.policy === "strict-hybrid" &&
    !(key && isSshHybridKey(key.algorithm) && capabilities.keyTypes.includes(key.algorithm))
  ) {
    return resolve(
      msg("Strict hybrid requires a supported hybrid sign-in key and server identity."),
    );
  }
  if (
    host.policy === "custom" &&
    ((!host.kex && !host.cipher) ||
      (host.kex && !capabilities.kex.includes(host.kex)) ||
      (host.cipher && !capabilities.ciphers.includes(host.cipher)))
  ) {
    return resolve(msg("Choose a supported exchange or cipher for this machine."));
  }
  return host;
}

export function plainSshOutput(data: string) {
  return data
    .replace(
      /\u001b(?:\][^\u0007\u001b]*(?:\u0007|\u001b\\|$)|\[[0-?]*[ -/]*[@-~]|[ -/]*[@-~])/g,
      "",
    )
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "");
}
