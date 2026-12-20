// @effect-diagnostics nodeBuiltinImport:off - OpenSSH and PuTTYgen use private local files.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import type { SshAction, SshCapabilities, SshKey } from "@zerocode/contracts/ssh";
import { fail, openAskpass, randomId, removeTemp, run } from "./native.ts";

export const wireAlgorithms = new Map([
  ["ed25519", "ssh-ed25519"],
  ["rsa-3072", "ssh-rsa"],
  ["rsa-4096", "ssh-rsa"],
  ["ecdsa-256", "ecdsa-sha2-nistp256"],
  ["ecdsa-384", "ecdsa-sha2-nistp384"],
  ["ecdsa-521", "ecdsa-sha2-nistp521"],
  ["ed25519-sk", "sk-ssh-ed25519@openssh.com"],
  ["ecdsa-sk", "sk-ecdsa-sha2-nistp256@openssh.com"],
  ["mldsa44-ed25519", "ssh-mldsa44-ed25519"],
  ["mldsa87-p384", "ssh-mldsa87-p384"],
]);

export const keyPath = (root: string, id: string) => {
  if (!/^[a-f0-9]{40}$/.test(id)) fail("SSH key is unavailable.");
  return NodePath.join(root, id + ".key");
};

type AddKey = Extract<SshAction, { type: "generateKey" | "importKey" }>;

function generationOptions(type: string) {
  const size = /^(rsa|ecdsa)-(\d+)$/u.exec(type);
  return size ? ["-t", size[1]!, "-b", size[2]!] : ["-t", type];
}

async function convertPpk(cwd: string, passphrase: string, fromPpk: boolean, signal: AbortSignal) {
  // Node's child stdin can be a socket that /dev/stdin cannot reopen. The fixed
  // pipeline gives Unix PuTTYgen an actual pipe and keeps the passphrase off disk.
  const converted = await run(
    "/bin/sh",
    [
      "-c",
      'cat | puttygen "$@"',
      "zerocode-ppk",
      fromPpk ? "backup.ppk" : "identity",
      "--old-passphrase",
      "/dev/stdin",
      "-O",
      fromPpk ? "private-openssh-new" : "private",
      ...(!fromPpk ? ["--ppk-param", "version=3"] : []),
      "-o",
      fromPpk ? "identity" : "backup.ppk",
    ],
    { cwd, input: passphrase + "\n", signal },
  );
  if (!converted.ok) fail("PuTTYgen could not convert this key. Check its format and passphrase.");
}

function verifyEncryption(body: string) {
  const bytes = Buffer.from(
    body.replace(/-----(?:BEGIN|END) OPENSSH PRIVATE KEY-----/g, ""),
    "base64",
  );
  const prefix = Buffer.from("openssh-key-v1\0");
  if (!bytes.subarray(0, prefix.length).equals(prefix) || bytes.length < prefix.length + 4) {
    fail("Expected an encrypted OpenSSH private key.");
  }
  const cipherLength = bytes.readUInt32BE(prefix.length);
  const cipher = bytes.subarray(prefix.length + 4, prefix.length + 4 + cipherLength);
  if (cipherLength === 0 || cipherLength !== cipher.length || cipher.toString() === "none") {
    fail("Protect the private key with a passphrase first.");
  }
}

async function readIdentity(cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal) {
  const key = await run("ssh-keygen", ["-y", "-f", "identity"], { cwd, env, signal });
  const match = /^([A-Za-z0-9@._-]+) ([A-Za-z0-9+/]+=*)(?:\s|$)/u.exec(key.stdout);
  if (!key.ok || !match) fail("Could not unlock this key. Check its passphrase and format.");
  const type = match[1]!;
  const blob = match[2]!;
  const fingerprint =
    "SHA256:" +
    NodeCrypto.createHash("sha256")
      .update(Buffer.from(blob, "base64"))
      .digest("base64")
      .replace(/=+$/u, "");
  return { type, body: type + " " + blob, fingerprint };
}

export async function createKey(
  root: string,
  desktop: boolean,
  action: AddKey,
  capabilities: SshCapabilities,
  signal: AbortSignal,
) {
  const generate = action.type === "generateKey";
  const passphrase = generate ? action.passphrase : (action.newPassphrase ?? action.passphrase);
  if (!passphrase.trim()) fail("Enter a passphrase to protect this SSH key.");
  if (generate && !capabilities.keyTypes.includes(action.algorithm))
    fail("This key type is unavailable on this machine.");
  const cwd = await NodeFSP.mkdtemp(NodePath.join(root, "key-"));
  const file = NodePath.join(cwd, "identity");
  try {
    const helper = await openAskpass(cwd, capabilities.version, async (prompt) => {
      if (!generate && /old passphrase/i.test(prompt)) return action.passphrase;
      if (!/passphrase/i.test(prompt)) return null;
      return passphrase;
    });
    try {
      const options = { cwd, env: helper.env, signal };
      if (generate) {
        const result = await run(
          "ssh-keygen",
          [
            "-q",
            ...generationOptions(action.algorithm),
            "-C",
            action.comment?.trim() || action.name,
            "-f",
            "identity",
          ],
          { ...options, timeout: action.algorithm.endsWith("-sk") ? 120_000 : 30_000 },
        );
        if (!result.ok)
          fail(
            action.algorithm.endsWith("-sk")
              ? "OpenSSH could not generate a security-key credential. Check the security key and touch it when prompted."
              : "OpenSSH could not generate this key. Check the key type and passphrase.",
          );
      } else {
        const body = action.privateKey.trim() + "\n";
        if (body.startsWith("PuTTY-User-Key-File-")) {
          if (!capabilities.ppk) fail("PuTTYgen with PPK support is unavailable here.");
          await NodeFSP.writeFile(NodePath.join(cwd, "backup.ppk"), body, {
            mode: 0o600,
            flag: "wx",
          });
          await convertPpk(cwd, action.passphrase, true, signal);
        } else {
          if (!/^-----BEGIN (?:OPENSSH |RSA |EC |ENCRYPTED )?PRIVATE KEY-----/u.test(body)) {
            fail("Choose an OpenSSH private key or a compatible PuTTY key.");
          }
          await NodeFSP.writeFile(file, body, { mode: 0o600, flag: "wx" });
        }
        // Rewriting also encrypts previously unprotected imports and strips trailing data.
        if (!(await run("ssh-keygen", ["-p", "-o", "-f", "identity"], options)).ok) {
          fail("OpenSSH could not import this key. Check its passphrase and format.");
        }
      }
      verifyEncryption(await NodeFSP.readFile(file, "utf8"));
      const identity = await readIdentity(cwd, helper.env, signal);
      let algorithm = [...wireAlgorithms].find(([, wire]) => wire === identity.type)?.[0];
      if (!algorithm) fail("This OpenSSH key type is unsupported.");
      if (identity.type === "ssh-rsa") {
        const bits = await run("ssh-keygen", ["-l", "-f", "identity"], options);
        const size = Number(bits.stdout.trim().split(/\s+/)[0]);
        if (!bits.ok || !Number.isInteger(size) || size < 2048)
          fail("Choose an RSA key with at least 2048 bits.");
        algorithm = "rsa-" + size;
      }
      if (generate && algorithm !== action.algorithm)
        fail("OpenSSH returned an unexpected key type.");
      const key: SshKey = {
        id: randomId(),
        name: action.name,
        algorithm,
        publicKey:
          identity.body + " " + (generate ? action.comment?.trim() || action.name : action.name),
        fingerprint: identity.fingerprint,
        exportable: desktop && !algorithm.endsWith("-sk"),
      };
      signal.throwIfAborted();
      await NodeFSP.chmod(file, 0o600);
      await NodeFSP.rename(file, keyPath(root, key.id));
      return key;
    } finally {
      helper.close();
    }
  } finally {
    await removeTemp(cwd);
  }
}

export async function exportKey(
  root: string,
  key: SshKey,
  action: Extract<SshAction, { type: "exportKey" }>,
  capabilities: SshCapabilities,
  signal: AbortSignal,
) {
  if (!key.exportable) fail("This key cannot be exported.");
  if (!action.passphrase.trim()) fail("Enter the current key passphrase to confirm export.");
  if (action.format === "ppk" && (!capabilities.ppk || key.algorithm.startsWith("mldsa"))) {
    fail("This key does not support PuTTY PPK export on this machine.");
  }
  const cwd = await NodeFSP.mkdtemp(NodePath.join(root, "export-"));
  try {
    const body = await NodeFSP.readFile(keyPath(root, key.id), "utf8");
    verifyEncryption(body);
    await NodeFSP.writeFile(NodePath.join(cwd, "identity"), body, { mode: 0o600, flag: "wx" });
    const helper = await openAskpass(cwd, capabilities.version, async (prompt) =>
      /passphrase/i.test(prompt) ? action.passphrase : null,
    );
    try {
      const identity = await readIdentity(cwd, helper.env, signal);
      if (identity.fingerprint !== key.fingerprint)
        fail("The public key no longer matches the stored private key.");
    } finally {
      helper.close();
    }
    if (action.format === "openssh") return body;
    await convertPpk(cwd, action.passphrase, false, signal);
    const ppk = await NodeFSP.readFile(NodePath.join(cwd, "backup.ppk"), "utf8");
    if (!/^PuTTY-User-Key-File-3: .+\r?\nEncryption: aes256-cbc\r?$/mu.test(ppk)) {
      fail("PuTTYgen did not create an encrypted PPK v3 backup.");
    }
    return ppk;
  } finally {
    await removeTemp(cwd);
  }
}
