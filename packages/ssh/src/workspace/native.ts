// @effect-diagnostics nodeBuiltinImport:off - Node-only OpenSSH adapter used from Electron and the server.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeSea from "node:sea";
import * as Schema from "effect/Schema";
import type { PtyProcess, PtySpawnInput } from "@zerocode/shared/PtyAdapter";

class WorkspaceError extends Schema.TaggedError<
  WorkspaceError,
  { readonly brand: unique symbol }
>()("SshWorkspaceError", {
  message: Schema.String,
}) {}

export const isWorkspaceError = Schema.is(WorkspaceError);

export function fail(message: string): never {
  throw new WorkspaceError({ message });
}

export function randomId() {
  return NodeCrypto.randomBytes(20).toString("hex");
}

export const windows = NodeProcess.platform === "win32";

export function run(
  executable: string,
  args: string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    input?: string;
    signal?: AbortSignal;
    timeout?: number;
    maxBuffer?: number;
  } = {},
) {
  return new Promise<{ stdout: string; stderr: string; ok: boolean }>((resolve) => {
    const child = NodeChildProcess.execFile(
      executable,
      args,
      {
        windowsHide: true,
        timeout: options.timeout ?? 15_000,
        maxBuffer: options.maxBuffer ?? 128 * 1024,
        encoding: "utf8",
        ...(options.cwd ? { cwd: options.cwd } : {}),
        ...(options.env ? { env: options.env } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      },
      (error, stdout, stderr) =>
        resolve({ ok: !error, stdout: stdout ?? "", stderr: stderr ?? "" }),
    );
    child.stdin?.on("error", () => {}).end(options.input);
  });
}

export async function privateDirectory(path: string) {
  await NodeFSP.mkdir(path, { recursive: true, mode: 0o700 });
  const info = await NodeFSP.lstat(path);
  if (!info.isDirectory() || (NodeProcess.getuid && info.uid !== NodeProcess.getuid())) {
    fail("The SSH storage directory is unavailable or has the wrong owner.");
  }
  if (!windows) {
    await NodeFSP.chmod(path, 0o700);
    return;
  }
  const system = NodePath.join(NodeProcess.env.SystemRoot ?? "C:\\Windows", "System32");
  const user = await run(NodePath.join(system, "whoami.exe"), ["/user", "/fo", "csv", "/nh"]);
  const sid = user.stdout.match(/S-1-\d+(?:-\d+)+/i)?.[0];
  if (
    !user.ok ||
    !sid ||
    !(
      await run(NodePath.join(system, "icacls.exe"), [
        path,
        "/inheritance:r",
        "/grant:r",
        "*" + sid + ":(OI)(CI)F",
      ])
    ).ok
  ) {
    fail("ZeroCode could not restrict access to its SSH files.");
  }
}

export function removeTemp(path: string) {
  return NodeFSP.rm(path, { force: true, recursive: true, maxRetries: 3 }).catch(() => undefined);
}

// OpenSSH starts a separate program for every prompt. Only a short-lived channel
// and random capability travel through the process environment, never the answer.
const askpassScript = String.raw`
const net = require("node:net");
const fs = require("node:fs");
const worker = require("node:worker_threads");
const args = process.argv.slice(2);
if (args[0] === __filename) args.shift();
const prompt = worker.isMainThread ? args.join(" ") : worker.workerData.prompt;
function ask() {
  const socket = net.createConnection(process.env.ZC_ASK_CHANNEL);
  socket.on("error", () => process.exit(1));
  socket.setTimeout(155000, () => process.exit(1));
  socket.write(JSON.stringify([process.env.ZC_ASK_TOKEN, prompt]) + "\n");
  let reply = "";
  socket.setEncoding("utf8");
  socket.on("data", data => { reply += data; });
  socket.on("end", () => {
    if (!reply.endsWith("\n")) process.exit(1);
    fs.writeSync(1,reply);
    process.exit(0);
  });
}
if (worker.isMainThread && require("node:sea").isSea()) {
  // The single-executable CLI preloads this helper before worker argv is set.
  const gate = new Int32Array(new SharedArrayBuffer(4));
  new worker.Worker(__filename, { workerData: { gate, prompt } });
  Atomics.wait(gate, 0, 0, 155000);
  process.exit(gate[0] === 1 ? 0 : 1);
}
if (!worker.isMainThread) process.on("exit", code => {
  Atomics.store(worker.workerData.gate, 0, code === 0 ? 1 : 2);
  Atomics.notify(worker.workerData.gate, 0);
});
ask();
`;

export async function openAskpass(
  cwd: string,
  sshVersion: string,
  ask: (prompt: string) => Promise<string | null>,
) {
  const channel = windows
    ? "\\\\.\\pipe\\zerocode-ssh-" + randomId()
    : NodePath.join(NodeOS.tmpdir().length > 46 ? "/tmp" : NodeOS.tmpdir(), "zc-ssh-" + randomId());
  const token = randomId();
  const helper = NodePath.join(cwd, "askpass.cjs");
  const executable = NodeProcess.execPath;
  const env: NodeJS.ProcessEnv = {
    ...NodeProcess.env,
    SSH_ASKPASS_REQUIRE: "force",
    DISPLAY: NodeProcess.env.DISPLAY || "zerocode",
    ZC_ASK_CHANNEL: channel,
    ZC_ASK_TOKEN: token,
    ELECTRON_RUN_AS_NODE: "1",
    TERM: "xterm-256color",
    LC_ALL: "C",
  };
  delete env.NODE_OPTIONS;
  delete env.ZEROCODE_SSH_AUTH_SECRET;
  if (NodeSea.isSea()) env.NODE_OPTIONS = '--require "' + helper.replaceAll("\\", "/") + '"';
  await NodeFSP.writeFile(helper, askpassScript, { flag: "wx", mode: 0o600 });
  // Git for Windows runs portable OpenSSH under MSYS, which execs one path.
  // Microsoft's Win32 port instead takes a Windows command line.
  if (windows && !/^OpenSSH_\d/u.test(sshVersion)) {
    env.SSH_ASKPASS = '"' + executable + '" "' + helper + '"';
  } else {
    env.ZC_ASK_NODE = executable;
    env.ZC_ASK_HELPER = helper;
    const launcher = NodePath.join(cwd, "askpass");
    env.SSH_ASKPASS = windows ? launcher.replaceAll("\\", "/") : launcher;
    await NodeFSP.writeFile(
      env.SSH_ASKPASS,
      '#!/bin/sh\nexec "$ZC_ASK_NODE" "$ZC_ASK_HELPER" "$@"\n',
      { flag: "wx", mode: 0o700 },
    );
  }
  const sockets = new Set<NodeNet.Socket>();
  const server = NodeNet.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => socket.destroy());
    socket.on("close", () => sockets.delete(socket));
    socket.setEncoding("utf8");
    socket.setTimeout(150_000, () => socket.destroy());
    let request = "";
    socket.on("data", (chunk: string) => {
      request += chunk;
      if (request.length > 16_384) {
        socket.destroy();
        return;
      }
      if (!request.includes("\n")) return;
      socket.pause();
      let value: unknown;
      try {
        value = JSON.parse(request);
      } catch {
        socket.destroy();
        return;
      }
      if (!Array.isArray(value) || value[0] !== token || typeof value[1] !== "string") {
        socket.destroy();
        return;
      }
      void ask(value[1]).then(
        (answer) => socket.end(answer === null ? "" : answer + "\n"),
        () => socket.destroy(),
      );
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(channel, resolve);
  });
  server.unref();
  let active = true;
  const close = () => {
    if (!active) return;
    active = false;
    for (const socket of sockets) socket.destroy();
    server.close();
  };
  return { env, close };
}

export type SpawnPty = (input: PtySpawnInput) => Promise<PtyProcess>;

export function spawnConsole(input: PtySpawnInput, spawnPty: SpawnPty) {
  if (!windows) return spawnPty({ ...input, args: ["-E", "connection", ...(input.args ?? [])] });
  // Win32 OpenSSH locks its -E file. A console application must redirect stderr
  // because Electron's GUI executable cannot inherit ConPTY handles. Only fixed,
  // single-token options are allowed here. One-off commands always use spawnPipes.
  const args = input.args ?? [];
  if (args.some((arg) => !/^[a-zA-Z0-9_.\\/@,$%:=+-]+$/.test(arg)))
    fail("Unsupported Windows SSH option.");
  return spawnPty({
    ...input,
    shell: NodePath.join(NodeProcess.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe"),
    env: { ...input.env, ZC_SSH_OPTIONS: args.join(" ") },
    args: ["/d", "/q", "/v:off", "/c", "ssh.exe", "%ZC_SSH_OPTIONS%", "2>connection"],
  });
}

export function spawnPipes(
  input: PtySpawnInput,
  onLog: (data: string) => void,
): Promise<PtyProcess> {
  const child = NodeChildProcess.spawn(input.shell, input.args, {
    cwd: input.cwd,
    env: input.env,
    windowsHide: true,
    stdio: "pipe",
  });
  child.stdin.on("error", () => {});
  if (input.args?.includes("-T")) child.stdin.end();
  child.stderr.setEncoding("utf8").on("data", onLog);
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("spawn", () => {
      resolve({
        pid: child.pid!,
        write: (data) => {
          child.stdin.write(data);
        },
        resize: () => {},
        kill: () => {
          child.kill();
        },
        onData: (cb) => {
          child.stdout.setEncoding("utf8").on("data", cb);
          return () => {
            child.stdout.off("data", cb);
            child.stderr.off("data", onLog);
          };
        },
        onExit: (cb) => {
          const onClose = (exitCode: number | null) =>
            cb({ exitCode: exitCode ?? -1, signal: null });
          child.once("close", onClose);
          return () => {
            child.off("close", onClose);
          };
        },
      });
    });
  });
}
