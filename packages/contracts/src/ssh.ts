import * as Schema from "effect/Schema";

export const sshHybridExchanges: readonly string[] = [
  "mlkem768x25519-sha256",
  "mlkem768nistp256-sha256",
  "mlkem1024nistp384-sha384",
  "sntrup761x25519-sha512",
  "sntrup761x25519-sha512@openssh.com",
];
export const isSshHybridExchange = (name: string) => sshHybridExchanges.includes(name);
export const sshHybridKeyTypes: readonly string[] = ["mldsa44-ed25519", "mldsa87-p384"];
export const isSshHybridKey = (name: string) => sshHybridKeyTypes.includes(name);

const text = Schema.String.check(
  Schema.isMaxLength(256),
  Schema.isPattern(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]*$/u),
);
const id = text.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/));
const name = text.check(Schema.isNonEmpty());
const hostPattern = /^[a-zA-Z0-9_:][a-zA-Z0-9_.:%-]*$/;
const accountPattern = /^[a-zA-Z0-9_][a-zA-Z0-9_.@\\$-]*$/;
const hostname = name.check(Schema.isPattern(hostPattern));
const username = name.check(Schema.isPattern(accountPattern));
const port = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }));
const algorithm = name.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_.@-]*$/));
const dimension = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 }));
const secret = Schema.String.check(Schema.isMaxLength(4096), Schema.isPattern(/^[^\0\r\n]*$/));
const data = Schema.String.check(Schema.isMaxLength(65536));
export const SshHost = Schema.Struct({
  id,
  label: name,
  hostname,
  username,
  port,
  groupId: Schema.optional(id),
  favorite: Schema.optional(Schema.Boolean),
  notes: Schema.optional(Schema.String.check(Schema.isMaxLength(4096))),
  production: Schema.optional(Schema.Boolean),
  lastUsedAt: Schema.optional(text),
  auth: Schema.Literals(["auto", "password", "key"]),
  keyId: Schema.optional(id),
  policy: Schema.Literals(["auto", "require-pq", "strict-hybrid", "custom"]),
  kex: Schema.optional(algorithm),
  cipher: Schema.optional(algorithm),
});
export type SshHost = typeof SshHost.Type;
export const SshGroup = Schema.Struct({ id, name });
export type SshGroup = typeof SshGroup.Type;
export const sshImportLimit = 500;
const importName = name.check(
  Schema.makeFilter((value) => value === value.trim() && !containsPrivateKey(value)),
);
export const SshHostCandidate = Schema.Struct({
  source: Schema.Literals(["PuTTY", "MobaXterm", "Termius", "OpenSSH"]),
  label: importName,
  hostname,
  port,
  username: Schema.optional(username),
  group: Schema.optional(importName),
});
export type SshHostCandidate = typeof SshHostCandidate.Type;
export const SshImportPreview = Schema.Struct({
  hosts: Schema.Array(SshHostCandidate).check(Schema.isMaxLength(sshImportLimit)),
  skipped: Schema.Int,
  truncated: Schema.Boolean,
});
export type SshImportPreview = typeof SshImportPreview.Type;
const SshImportHost = Schema.Struct({ ...SshHostCandidate.fields, username });
export type SshImportHost = typeof SshImportHost.Type;
export const SshKey = Schema.Struct({
  id,
  name,
  algorithm,
  publicKey: Schema.String,
  fingerprint: name,
  exportable: Schema.optional(Schema.Boolean),
});
export type SshKey = typeof SshKey.Type;
const strings = Schema.Array(Schema.String);
export const SshCapabilities = Schema.Struct({
  keyTypes: strings,
  kex: strings,
  ciphers: strings,
  ppk: Schema.Boolean,
  agent: Schema.Boolean,
  hostImport: Schema.optional(Schema.Literals(["scan", "file"])),
  termiusImport: Schema.optional(Schema.Boolean),
  version: Schema.String,
});
export type SshCapabilities = typeof SshCapabilities.Type;
export const SshCatalog = Schema.Struct({
  hosts: Schema.Array(SshHost),
  groups: Schema.Array(SshGroup),
  keys: Schema.Array(SshKey),
  capabilities: SshCapabilities,
});
export type SshCatalog = typeof SshCatalog.Type;
export const SshSession = Schema.Struct({
  id,
  host: SshHost,
  oneOff: Schema.optional(Schema.Boolean),
  status: Schema.Literals(["connecting", "connected", "exited"]),
  fingerprint: Schema.optional(name),
  kex: Schema.optional(text),
  cipher: Schema.optional(text),
  hostKey: Schema.optional(text),
  message: Schema.optional(Schema.String),
  exitCode: Schema.optional(Schema.Int),
});
export type SshSession = typeof SshSession.Type;
export const SshPrompt = Schema.Struct({
  id,
  sessionId: id,
  kind: Schema.Literals(["trust", "password", "passphrase", "challenge"]),
  message: Schema.String,
  fingerprint: Schema.optional(name),
});
export type SshPrompt = typeof SshPrompt.Type;
export const SshEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("session"), session: SshSession }),
  Schema.Struct({
    type: Schema.Literal("data"),
    sessionId: id,
    data: Schema.String,
    offset: Schema.optional(Schema.Int),
  }),
  Schema.Struct({ type: Schema.Literal("prompt"), prompt: SshPrompt }),
]);
export type SshEvent = typeof SshEvent.Type;

export const SshAction = Schema.Union([
  Schema.Struct({ type: Schema.Literal("catalog") }),
  Schema.Struct({ type: Schema.Literal("discover") }),
  Schema.Struct({ type: Schema.Literal("scanHosts") }),
  Schema.Struct({ type: Schema.Literal("scanTermius") }),
  Schema.Struct({
    type: Schema.Literal("importHosts"),
    hosts: Schema.Array(SshImportHost).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(sshImportLimit),
    ),
  }),
  Schema.Struct({ type: Schema.Literal("saveHost"), host: SshHost }),
  Schema.Struct({ type: Schema.Literal("deleteHost"), id }),
  Schema.Struct({ type: Schema.Literal("saveGroup"), group: SshGroup }),
  Schema.Struct({ type: Schema.Literal("deleteGroup"), id }),
  Schema.Struct({
    type: Schema.Literal("generateKey"),
    name,
    algorithm,
    comment: Schema.optional(text),
    passphrase: secret,
  }),
  Schema.Struct({
    type: Schema.Literal("importKey"),
    name,
    privateKey: data,
    passphrase: secret,
    newPassphrase: Schema.optional(secret),
  }),
  Schema.Struct({ type: Schema.Literal("renameKey"), id, name }),
  Schema.Struct({ type: Schema.Literal("deleteKey"), id }),
  Schema.Struct({
    type: Schema.Literal("exportKey"),
    id,
    format: Schema.Literals(["openssh", "ppk"]),
    passphrase: secret,
  }),
  Schema.Struct({
    type: Schema.Literal("connect"),
    host: SshHost,
    cols: dimension,
    rows: dimension,
    command: Schema.optional(data),
  }),
  Schema.Struct({
    type: Schema.Literal("answer"),
    id,
    sessionId: id,
    value: Schema.NullOr(secret),
  }),
  Schema.Struct({ type: Schema.Literal("write"), sessionId: id, data }),
  Schema.Struct({
    type: Schema.Literal("resize"),
    sessionId: id,
    cols: dimension,
    rows: dimension,
  }),
  Schema.Struct({ type: Schema.Literal("disconnect"), sessionId: id }),
  Schema.Struct({ type: Schema.Literal("installKey"), sessionId: id, keyId: id }),
  Schema.Struct({ type: Schema.Literal("sessions") }),
  Schema.Struct({ type: Schema.Literal("history"), sessionId: id }),
  Schema.Struct({ type: Schema.Literal("forgetTrust"), hostname, port }),
]);
export type SshAction = typeof SshAction.Type;
export const SshReply = Schema.Struct({
  catalog: Schema.optional(SshCatalog),
  key: Schema.optional(SshKey),
  session: Schema.optional(SshSession),
  sessions: Schema.optional(Schema.Array(SshSession)),
  discovered: Schema.optional(strings),
  preview: Schema.optional(SshImportPreview),
  imported: Schema.optional(Schema.Int),
  encryptedKey: Schema.optional(Schema.String),
  history: Schema.optional(Schema.String),
  historyOffset: Schema.optional(Schema.Int),
  prompts: Schema.optional(Schema.Array(SshPrompt)),
});
export type SshReply = typeof SshReply.Type;

export class SshError extends Schema.TaggedError<SshError, { readonly brand: unique symbol }>()(
  "SshError",
  { message: Schema.String },
) {}

const threadId = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(512));
export const SshProfileProposal = Schema.Struct({
  host: Schema.optional(hostname),
  username: Schema.optional(username),
  port: Schema.optional(port),
  label: Schema.optional(name),
  group: Schema.optional(name),
  reason: Schema.optional(text),
});
export const SshControlProposal = Schema.Struct({
  action: Schema.Literals(["connect", "execute", "read", "status", "disconnect", "interrupt"]),
  host: Schema.optional(name),
  mode: Schema.optional(Schema.Literals(["live", "once"])),
  reason: Schema.optional(text),
  command: Schema.optional(
    Schema.String.check(
      Schema.isNonEmpty(),
      Schema.isMaxLength(4096),
      Schema.isPattern(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u),
    ),
  ),
});
export const SshAgentRequest = Schema.Struct({
  ...SshProfileProposal.fields,
  ...SshControlProposal.fields,
  action: Schema.Literals([
    "profile",
    "connect",
    "execute",
    "read",
    "status",
    "disconnect",
    "interrupt",
  ]),
  id,
  threadId,
  origin: Schema.optional(name),
  sessionId: Schema.optional(id),
  fingerprint: Schema.optional(name),
});
export type SshAgentRequest = typeof SshAgentRequest.Type;
export const SshAgentResult = Schema.Struct({
  message: Schema.String.check(Schema.isMaxLength(1024)),
  output: Schema.optional(Schema.String.check(Schema.isMaxLength(16384))),
});
export type SshAgentResult = typeof SshAgentResult.Type;
export const SshAgentAction = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("attach"),
    threadId,
    sessionId: id,
    origin: name,
    fingerprint: Schema.optional(name),
  }),
  Schema.Struct({ type: Schema.Literal("detach"), threadId, sessionId: id }),
  Schema.Struct({ type: Schema.Literals(["claim", "decline"]), threadId, id }),
  Schema.Struct({ type: Schema.Literal("complete"), threadId, id, result: SshAgentResult }),
]);
export type SshAgentAction = typeof SshAgentAction.Type;

export function parseSshDestination(
  input: string,
): { hostname: string; username?: string; port?: number } | null {
  if (input.length > 1024 || /[\r\n\0]/.test(input)) return null;
  const match =
    /^(?:ssh\s+(?:-p\s+(\d{1,5})\s+)?)?(?:(\S+)@)?(\[[a-fA-F0-9:.%_-]+\]|[^\s:@]+|[a-fA-F0-9]*:[a-fA-F0-9:]*:[a-fA-F0-9:.]*)(?::(\d{1,5}))?$/.exec(
      input.trim(),
    );
  if (!match?.[3] || (match[1] && match[4])) return null;
  const host = match[3].replace(/^\[|\]$/g, "");
  const user = match[2];
  const rawPort = match[1] ?? match[4];
  if (
    host.length > 256 ||
    !hostPattern.test(host) ||
    (user && (user.length > 256 || !accountPattern.test(user))) ||
    (rawPort && (Number(rawPort) < 1 || Number(rawPort) > 65535))
  )
    return null;
  return {
    hostname: host,
    ...(user ? { username: user } : {}),
    ...(rawPort ? { port: Number(rawPort) } : {}),
  };
}
export function containsPrivateKey(input: string): boolean {
  return /-----BEGIN (?:[A-Z0-9 ]{1,32} )?PRIVATE KEY-----|PuTTY-User-Key-File-\d+:/i.test(input);
}
