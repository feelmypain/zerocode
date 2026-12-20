import {
  isSshHybridExchange,
  sshHybridExchanges,
  sshHybridKeyTypes,
  type SshCapabilities,
  type SshHost,
  type SshKey,
  type SshSession,
} from "@zerocode/contracts/ssh";
import { wireAlgorithms } from "./keys.ts";
import { fail, run, windows } from "./native.ts";
import { hasTermiusProfile } from "./termius.ts";

const exchangePreference = [
  ...sshHybridExchanges,
  "curve25519-sha256",
  "curve25519-sha256@libssh.org",
  "ecdh-sha2-nistp256",
  "ecdh-sha2-nistp384",
  "ecdh-sha2-nistp521",
  "diffie-hellman-group-exchange-sha256",
  "diffie-hellman-group16-sha512",
  "diffie-hellman-group18-sha512",
  "diffie-hellman-group14-sha256",
];
const ciphers = [
  "chacha20-poly1305@openssh.com",
  "aes256-gcm@openssh.com",
  "aes128-gcm@openssh.com",
];

export async function inspectOpenSsh(): Promise<SshCapabilities> {
  const [version, exchanges, types, cipherTypes, putty, agent, termius] = await Promise.all([
    run("ssh", ["-V"]),
    run("ssh", ["-Q", "kex"]),
    run("ssh", ["-Q", "key"]),
    run("ssh", ["-Q", "cipher"]),
    windows ? undefined : run("puttygen", ["--help"]),
    run("ssh-add", ["-l"], { timeout: 3_000 }),
    windows && hasTermiusProfile(),
  ]);
  const supportedKeys = new Set(types.stdout.split(/\s+/));
  const supportedKex = new Set(exchanges.stdout.split(/\s+/));
  const supportedCiphers = new Set(cipherTypes.stdout.split(/\s+/));
  return {
    hostImport: "scan",
    ...(termius ? { termiusImport: true } : {}),
    version: version.ok
      ? ((version.stderr || version.stdout).trim().split(",")[0] ?? "OpenSSH")
      : "OpenSSH unavailable",
    kex: exchangePreference.filter((algorithm) => supportedKex.has(algorithm)),
    ciphers: ciphers.filter((cipher) => supportedCiphers.has(cipher)),
    keyTypes: [...wireAlgorithms]
      .filter(([, wire]) => supportedKeys.has(wire))
      .map(([label]) => label),
    agent: agent.ok || agent.stdout.includes("The agent has no identities"),
    ppk:
      !!putty?.ok &&
      putty.stdout.includes("--ppk-param") &&
      putty.stdout.includes("--old-passphrase"),
  };
}

export function securityOptions(host: SshHost, caps: SshCapabilities, key: SshKey | undefined) {
  if (!caps.kex.length || !caps.ciphers.length)
    fail("Install a current OpenSSH client on the connecting machine.");
  const requirePq = host.policy === "require-pq" || host.policy === "strict-hybrid";
  const exchanges = requirePq ? caps.kex.filter(isSshHybridExchange) : caps.kex;
  if (!exchanges.length) fail("This OpenSSH client cannot enforce post-quantum exchange.");
  if (host.policy === "custom" && !host.kex && !host.cipher)
    fail("Choose a supported key exchange or cipher.");
  if (host.auth === "auto" && !caps.agent)
    fail("The SSH agent is unavailable. Select a key or password instead.");
  if (host.kex && !exchanges.includes(host.kex))
    fail("The requested key exchange is unavailable under this policy.");
  if (host.cipher && !caps.ciphers.includes(host.cipher))
    fail("The requested cipher is unavailable.");
  const args = [
    "-o",
    "KexAlgorithms=" + (host.kex ?? exchanges.join(",")),
    "-o",
    "Ciphers=" + (host.cipher ?? caps.ciphers.join(",")),
  ];
  if (host.policy === "strict-hybrid") {
    const supported = sshHybridKeyTypes.filter((type) => caps.keyTypes.includes(type));
    if (host.auth !== "key" || !key || !supported.includes(key.algorithm)) {
      fail("Strict hybrid requires a supported ML-DSA hybrid sign-in key and server key.");
    }
    args.push(
      "-o",
      "HostKeyAlgorithms=" + supported.map((type) => wireAlgorithms.get(type)).join(","),
      "-o",
      "PubkeyAcceptedAlgorithms=" + wireAlgorithms.get(key.algorithm),
    );
  }
  if (host.auth === "key" && !key) fail("Select a saved SSH key first.");
  return args;
}

export function sshArgs(host: SshHost, options: string[], trusted: boolean, command?: string) {
  const authentication =
    host.auth === "key"
      ? [
          "-o",
          "PreferredAuthentications=publickey",
          "-o",
          "IdentitiesOnly=yes",
          "-o",
          "IdentityAgent=none",
          "-o",
          "IdentityFile=none",
          "-i",
          "../" + host.keyId + ".key",
        ]
      : host.auth === "password"
        ? [
            "-o",
            "PreferredAuthentications=password,keyboard-interactive",
            "-o",
            "PubkeyAuthentication=no",
            "-o",
            "IdentityAgent=none",
          ]
        : ["-o", "PreferredAuthentications=publickey", "-o", "IdentityFile=none"];
  return [
    "-F",
    "none",
    "-e",
    "none",
    "-a",
    "-x",
    "-o",
    "ClearAllForwardings=yes",
    "-o",
    "ControlMaster=no",
    "-o",
    "ConnectTimeout=12",
    "-o",
    "ServerAliveInterval=30",
    "-o",
    "ServerAliveCountMax=3",
    "-o",
    "UpdateHostKeys=no",
    "-o",
    "CheckHostIP=no",
    "-o",
    "VerifyHostKeyDNS=no",
    "-o",
    "HashKnownHosts=no",
    "-o",
    "GlobalKnownHostsFile=none",
    "-o",
    "UserKnownHostsFile=trusted",
    "-o",
    "StrictHostKeyChecking=" + (trusted ? "yes" : "ask"),
    "-o",
    "NumberOfPasswordPrompts=1",
    ...options,
    ...authentication,
    "-l",
    host.username,
    "-p",
    String(host.port),
    command === undefined ? "-tt" : "-T",
    "--",
    host.hostname,
    ...(command === undefined ? [] : [command]),
  ];
}

export function firstUseFingerprint(prompt: string) {
  if (!/authenticity of host/i.test(prompt) || !/yes\/no/i.test(prompt)) return undefined;
  return /key fingerprint is:? (SHA256:[A-Za-z0-9+/]{43})(?=\.?(?:\s|$))/iu.exec(prompt)?.[1];
}

export function inspectLog(log: string) {
  const kex = /^debug1: kex: algorithm: (\S+)/m.exec(log)?.[1];
  const hostKey = /^debug1: kex: host key algorithm: (\S+)/m.exec(log)?.[1];
  const fingerprint = /^debug1: Server host key: \S+ (SHA256:[A-Za-z0-9+/]{43})\s*$/m.exec(
    log,
  )?.[1];
  const outbound = /^debug1: kex: client->server cipher: (\S+)/m.exec(log)?.[1];
  const inbound = /^debug1: kex: server->client cipher: (\S+)/m.exec(log)?.[1];
  const method = /^Authenticated to .+ using "([a-z-]+)"\.\s*$/m.exec(log)?.[1];
  const acceptedKey =
    /^debug1: Server accepts key: [^\r\n]+ (SHA256:[A-Za-z0-9+/]{43})(?:\s|$)/m.exec(log)?.[1];
  const details: Partial<SshSession> = {
    ...(kex ? { kex } : {}),
    ...(hostKey ? { hostKey } : {}),
    ...(fingerprint ? { fingerprint } : {}),
    ...(outbound && outbound === inbound ? { cipher: outbound } : {}),
  };
  return { method, details, acceptedKey };
}

// In non-PTY mode OpenSSH shares stderr with the remote command. Never
// forward its pre-authentication diagnostics, paths or command echo.
export function commandErrors(log: string) {
  const command = /^debug1: Sending command: [^\n]*\n/m.exec(log);
  if (!command) return "";
  return log
    .slice(command.index + command[0].length)
    .replace(/debug\d: [^\n]*(?:\n|$)/g, "")
    .replace(/^(?:Transferred: sent |Bytes per second: sent )[^\n]*(?:\n|$)/gm, "");
}

export function sshFailure(log: string) {
  if (
    /REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed|No .* host key is known/i.test(
      log,
    )
  ) {
    return "Server identity could not be verified. Check the fingerprint independently before resetting trust.";
  }
  if (/no matching key exchange|no matching host key|no matching cipher/i.test(log)) {
    return "The server cannot satisfy your SSH security requirements.";
  }
  if (
    /permission denied|authentication failed|too many authentication failures|incorrect passphrase/i.test(
      log,
    )
  ) {
    return "Sign-in failed. Check the username and authentication method.";
  }
  if (/Could not resolve hostname/i.test(log))
    return "Could not resolve this hostname on the connecting machine.";
  if (/timed out|connection refused|connection closed|unreachable|no route to host/i.test(log)) {
    return "Could not reach the server. Check its address, port and network.";
  }
  return "The SSH connection ended unexpectedly. Check the service and your OpenSSH installation.";
}
