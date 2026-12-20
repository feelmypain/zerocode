// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - The PTY adapter owns its debounce and sign-in deadlines outside Effect.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeTimers from "node:timers";
import {
  isSshHybridExchange,
  type SshAction,
  type SshCapabilities,
  type SshEvent,
  type SshHost,
  type SshKey,
  type SshPrompt,
  type SshSession,
} from "@zerocode/contracts/ssh";
import { retainedTerminalHistory } from "@zerocode/contracts/terminal";
import type { PtyProcess } from "@zerocode/shared/PtyAdapter";
import { keyPath } from "./keys.ts";
import {
  fail,
  openAskpass,
  randomId,
  removeTemp,
  run,
  spawnConsole,
  spawnPipes,
  windows,
  isWorkspaceError,
  type SpawnPty,
} from "./native.ts";
import {
  commandErrors,
  firstUseFingerprint,
  inspectLog,
  securityOptions,
  sshArgs,
  sshFailure,
} from "./policy.ts";

const HISTORY_LIMIT = 512 * 1024;
const INSTALL_PUBLIC_KEY = [
  "set -eu",
  "umask 077",
  "IFS= read -r key",
  '[ -n "$key" ]',
  '[ -n "$HOME" ] && [ ! -L "$HOME/.ssh" ] || exit 1',
  'mkdir -p "$HOME/.ssh"',
  'file="$HOME/.ssh/authorized_keys"',
  '[ ! -L "$file" ] || exit 1',
  '[ ! -e "$file" ] || [ -f "$file" ] || exit 1',
  'touch "$file"',
  'chmod 700 "$HOME/.ssh"',
  'chmod 600 "$file"',
  'if ! grep -Fq -- "$key" "$file"; then printf \'\\n%s\\n\' "$key" >> "$file"; fi',
].join("; ");

export function trustPath(root: string, host: Pick<SshHost, "hostname" | "port">) {
  const digest = NodeCrypto.createHash("sha256")
    .update(host.hostname.toLowerCase() + "\0" + host.port)
    .digest("hex");
  return NodePath.join(root, "host-" + digest);
}

type Connect = Extract<SshAction, { type: "connect" }>;

interface TerminalOptions {
  root: string;
  owner: string;
  input: Connect;
  capabilities: SshCapabilities;
  keyFingerprint?: string;
  policy: string[];
  pendingTrust: Set<string>;
  spawnPty?: SpawnPty;
  notify: (event: SshEvent) => void;
  onConnect: () => void;
  onExit: () => void;
}

type PendingPrompt = { prompt: SshPrompt; resolve: (value: string | null) => void };

export class SshTerminal {
  readonly owner: string;
  readonly trustFile: string;
  readonly #options: TerminalOptions;
  readonly #controller = new AbortController();
  #session: SshSession;
  #process: PtyProcess | undefined;
  #pending: PendingPrompt | undefined;
  #history = "";
  #offset = 0;
  #queued = "";
  #timer: NodeJS.Timeout | undefined;
  #grid: { cols: number; rows: number };
  #installing = false;

  constructor(options: TerminalOptions) {
    this.#options = options;
    const { host, cols, rows } = options.input;
    this.#grid = { cols, rows };
    this.owner = options.owner;
    this.#session = {
      id: randomId(),
      host,
      status: "connecting",
      ...(options.input.command !== undefined ? { oneOff: true } : {}),
    };
    this.trustFile = trustPath(options.root, host);
  }

  get session() {
    return this.#session;
  }
  get prompt() {
    return this.#pending?.prompt;
  }

  history() {
    this.#flush();
    return {
      history: retainedTerminalHistory(this.#history, HISTORY_LIMIT),
      historyOffset: this.#offset,
    };
  }

  #flush() {
    NodeTimers.clearTimeout(this.#timer);
    this.#timer = undefined;
    const output = this.#queued;
    if (!output) return;
    this.#queued = "";
    this.#history += output;
    if (this.#history.length > HISTORY_LIMIT + 64 * 1024) {
      this.#history = retainedTerminalHistory(this.#history, HISTORY_LIMIT);
    }
    this.#offset += output.length;
    this.#options.notify({
      type: "data",
      sessionId: this.#session.id,
      data: output,
      offset: this.#offset,
    });
  }

  #output(data: string) {
    if (this.#session.status === "exited") return;
    this.#queued += data;
    if (this.#queued.length >= 32_768) this.#flush();
    else this.#timer ??= NodeTimers.setTimeout(() => this.#flush(), 12);
  }

  write(data: string) {
    if (
      this.#session.status !== "connected" ||
      !this.#process ||
      this.#pending ||
      this.#options.input.command !== undefined
    ) {
      fail("This SSH terminal is not accepting input.");
    }
    this.#process.write(data);
  }

  resize(cols: number, rows: number) {
    this.#grid = { cols, rows };
    if (this.#session.status !== "exited") this.#process?.resize(cols, rows);
  }

  answer(id: string, value: string | null) {
    const current = this.#pending;
    if (!current || current.prompt.id !== id) fail("This SSH prompt is no longer active.");
    current.resolve(value);
    if (value === null && !this.#installing) this.close("Sign-in cancelled.");
  }

  #ask(kind: SshPrompt["kind"], message: string, fingerprint?: string) {
    const signal = this.#controller.signal;
    if (signal.aborted || this.#pending) return Promise.resolve(null);
    const prompt: SshPrompt = {
      id: randomId(),
      sessionId: this.#session.id,
      kind,
      message,
      ...(fingerprint ? { fingerprint } : {}),
    };
    return new Promise<string | null>((resolve) => {
      const expire = NodeTimers.setTimeout(() => {
        this.#pending?.resolve(null);
        if (!this.#installing) this.close("SSH verification timed out.");
      }, 120_000);
      expire.unref();
      this.#pending = {
        prompt,
        resolve: (answer) => {
          NodeTimers.clearTimeout(expire);
          this.#pending = undefined;
          resolve(answer);
        },
      };
      this.#options.notify({ type: "prompt", prompt });
    });
  }

  #credential(prompt: string, auth: SshHost["auth"]) {
    if (this.#controller.signal.aborted) return Promise.resolve(null);
    if (auth === "key" && /^Enter passphrase for key /i.test(prompt))
      return this.#ask("passphrase", "Unlock your SSH key for this connection.");
    if (auth === "password" && /^(?:[^\n]*'s )?password:\s*$/i.test(prompt))
      return this.#ask("password", "Enter the password for this account.");
    if (/yes\/no|authenticity of host/i.test(prompt)) return Promise.resolve(null);
    const message = prompt
      .replace(/[\p{Cc}\p{Cf}]/gu, " ")
      .slice(0, 320)
      .trim();
    return this.#ask("challenge", "The server requests verification. " + message);
  }

  #update(changes: Partial<SshSession>) {
    this.#session = { ...this.#session, ...changes };
    this.#options.notify({ type: "session", session: this.#session });
  }

  #finish(message?: string, exitCode?: number) {
    if (this.#session.status === "exited") return;
    this.#flush();
    this.#controller.abort();
    this.#pending?.resolve(null);
    this.#update({
      status: "exited",
      ...(message ? { message } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
    });
    this.#options.onExit();
  }

  close(message = "Disconnected.") {
    if (this.#session.status === "exited") return;
    this.#finish(message);
    try {
      this.#process?.kill();
    } catch {
      /* The process can exit while the PTY is closing. */
    }
  }

  async start() {
    const { input, root, policy, pendingTrust, spawnPty } = this.#options;
    const { host, command } = input;
    const signal = this.#controller.signal;
    let cwd: string | undefined;
    let releaseTrust = false;
    try {
      cwd = await NodeFSP.mkdtemp(NodePath.join(root, "session-"));
      const trace = NodePath.join(cwd, "connection");
      const trustedFile = NodePath.join(cwd, "trusted");
      let trusted = true;
      try {
        await NodeFSP.copyFile(this.trustFile, trustedFile);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        if (pendingTrust.has(this.trustFile))
          fail("Verify the first connection to this host before opening another.");
        pendingTrust.add(this.trustFile);
        releaseTrust = true;
        trusted = false;
      }
      signal.throwIfAborted();
      let acceptedFingerprint: string | undefined;
      const helper = await openAskpass(cwd, this.#options.capabilities.version, async (prompt) => {
        if (trusted) return this.#credential(prompt, host.auth);
        const fingerprint = firstUseFingerprint(prompt);
        if (!fingerprint) return null;
        const answer = await this.#ask(
          "trust",
          "Compare this server fingerprint with one from your host or administrator.",
          fingerprint,
        );
        if (answer !== "yes" || signal.aborted) return null;
        acceptedFingerprint = fingerprint;
        trusted = true;
        return "yes";
      });
      try {
        signal.throwIfAborted();
        const launch = {
          shell: windows ? "ssh.exe" : "ssh",
          args: ["-v", ...sshArgs(host, policy, trusted, command)],
          cwd,
          env: helper.env,
          ...this.#grid,
        };
        let finalLog = "";
        const consolePty = command === undefined ? spawnPty : undefined;
        const process = await (consolePty
          ? spawnConsole(launch, consolePty)
          : spawnPipes(launch, (chunk) => {
              if (finalLog.length < 64 * 1024) finalLog += chunk;
            }));
        this.#process = process;
        if (signal.aborted) {
          process.kill();
          return;
        }
        const detach = process.onData((data) => this.#output(data));
        let metadata: Promise<void> | undefined;
        const collect = async () => {
          if (consolePty) {
            // Win32 can coalesce file changes until close. Stop checking as soon as login completes.
            const file = await NodeFSP.open(trace, "r").catch(() => undefined);
            if (!file) return;
            try {
              const bytes = Buffer.alloc(64 * 1024);
              const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
              finalLog = bytes.toString("utf8", 0, bytesRead);
            } finally {
              await file.close();
            }
          }
          const { method, details, acceptedKey } = inspectLog(finalLog);
          if (!method || signal.aborted || this.#session.status !== "connecting") return;
          if (
            !trusted ||
            !details.fingerprint ||
            (releaseTrust && details.fingerprint !== acceptedFingerprint)
          )
            fail("OpenSSH could not verify the connected server.");
          if (
            (host.auth !== "password" && method !== "publickey") ||
            (host.auth === "key" && acceptedKey !== this.#options.keyFingerprint)
          )
            fail("The server did not verify the selected SSH key.");
          if (
            host.policy === "strict-hybrid" &&
            (!details.kex ||
              !isSshHybridExchange(details.kex) ||
              !details.hostKey?.startsWith("ssh-mldsa"))
          )
            fail("OpenSSH could not confirm strict hybrid authentication.");
          if (releaseTrust) {
            await NodeFSP.copyFile(trustedFile, this.trustFile, NodeFSP.constants.COPYFILE_EXCL);
            pendingTrust.delete(this.trustFile);
            releaseTrust = false;
          }
          if (signal.aborted) return;
          this.#update({ status: "connected", ...details });
          this.#options.onConnect();
          helper.close();
          if (consolePty) await NodeFSP.rm(trace, { force: true }).catch(() => undefined);
        };
        let watch: NodeJS.Timeout | undefined;
        const inspect = () => {
          if (!metadata)
            metadata = collect().finally(() => {
              metadata = undefined;
            });
          return metadata;
        };
        const scan = () => {
          void inspect()
            .then(() => {
              if (!signal.aborted && this.#session.status === "connecting")
                watch = NodeTimers.setTimeout(scan, 200);
            })
            .catch(() => this.close("OpenSSH could not verify this connection."));
        };
        try {
          const signInTimeout = NodeTimers.setTimeout(() => {
            if (this.#session.status === "connecting") this.close("SSH verification timed out.");
          }, 180_000);
          signal.addEventListener("abort", () => NodeTimers.clearTimeout(signInTimeout), {
            once: true,
          });
          const exit = new Promise<number>((resolve) =>
            process.onExit((event) => resolve(event.exitCode)),
          );
          scan();
          const code = await exit;
          NodeTimers.clearTimeout(signInTimeout);
          NodeTimers.clearTimeout(watch);
          if (!signal.aborted) {
            await metadata;
            await inspect();
            const failure = this.#session.status === "connecting" || code === 255;
            if (command !== undefined && !failure) this.#output(commandErrors(finalLog));
            this.#finish(failure ? sshFailure(finalLog) : undefined, code);
          }
        } finally {
          NodeTimers.clearTimeout(watch);
          detach();
        }
      } finally {
        helper.close();
      }
    } catch (error) {
      this.close(
        isWorkspaceError(error)
          ? error.message
          : "Could not start OpenSSH on the connecting machine.",
      );
    } finally {
      this.#process = undefined;
      if (releaseTrust) pendingTrust.delete(this.trustFile);
      if (cwd) await removeTemp(cwd);
    }
  }

  async installKey(key: SshKey) {
    const { host, fingerprint } = this.#session;
    const { root, policy, capabilities } = this.#options;
    if (
      this.#session.status !== "connected" ||
      !fingerprint ||
      this.#installing ||
      this.#options.input.command !== undefined
    ) {
      fail("Open a verified interactive SSH session before installing a key.");
    }
    const proof: SshHost = { ...host, auth: "key", keyId: key.id };
    const proofPolicy = securityOptions(proof, capabilities, key);
    const signal = this.#controller.signal;
    this.#installing = true;
    let cwd: string | undefined;
    try {
      await NodeFSP.access(keyPath(root, key.id));
      cwd = await NodeFSP.mkdtemp(NodePath.join(root, "install-"));
      await NodeFSP.copyFile(this.trustFile, NodePath.join(cwd, "trusted"));
      let auth = host.auth;
      const helper = await openAskpass(cwd, capabilities.version, async (prompt) =>
        this.#credential(prompt, auth),
      );
      try {
        const args = { cwd, env: helper.env, signal, timeout: 140_000 };
        const line = key.publicKey.split(" ").slice(0, 2).join(" ");
        const installed = await run(
          "ssh",
          ["-v", ...sshArgs(host, policy, true, INSTALL_PUBLIC_KEY)],
          { ...args, input: line + "\n" },
        );
        const login = inspectLog(installed.stderr);
        if (!installed.ok || login.details.fingerprint !== fingerprint)
          fail(
            "Could not install this public key. Check your login and the server's authorized_keys permissions.",
          );
        auth = "key";
        const verified = await run(
          "ssh",
          ["-v", ...sshArgs(proof, proofPolicy, true, "true")],
          args,
        );
        const verification = inspectLog(verified.stderr);
        if (
          !verified.ok ||
          verification.method !== "publickey" ||
          verification.acceptedKey !== key.fingerprint ||
          verification.details.fingerprint !== fingerprint
        ) {
          fail(
            "Key added, but sign-in with it failed. Keep the original session open and check server permissions.",
          );
        }
      } finally {
        helper.close();
      }
    } finally {
      this.#pending?.resolve(null);
      this.#installing = false;
      if (cwd) await removeTemp(cwd);
    }
  }
}
