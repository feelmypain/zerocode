// @effect-diagnostics nodeBuiltinImport:off - Isolated native key and askpass fixtures never use real SSH destinations.
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import { describe, expect, it } from "@effect/vitest";
import type {
  SshCapabilities,
  SshEvent,
  SshHost,
  SshKey,
  SshPrompt,
  SshSession,
} from "@zerocode/contracts/ssh";
import type { PtyExitEvent, PtySpawnInput } from "@zerocode/shared/PtyAdapter";
import * as Effect from "effect/Effect";
import { createSshWorkspace } from "./workspace.ts";
import { scanSshHosts } from "./workspace/importHosts.ts";
import { openAskpass, run, spawnConsole, windows } from "./workspace/native.ts";
import {
  commandErrors,
  firstUseFingerprint,
  securityOptions,
  sshArgs,
} from "./workspace/policy.ts";
import { trustPath } from "./workspace/session.ts";
import { hasTermiusProfile, readTermiusPreview, termiusSelection } from "./workspace/termius.ts";

const host: SshHost = {
  id: "test",
  label: "Build server",
  hostname: "build.example",
  username: "developer",
  port: 2222,
  auth: "password",
  policy: "auto",
};
const pq = "mlkem768x25519-sha256";
const classical = "curve25519-sha256";
const cipher = "aes256-gcm@openssh.com";
const caps: SshCapabilities = {
  kex: [pq, classical],
  keyTypes: ["ed25519", "mldsa44-ed25519"],
  ciphers: [cipher],
  agent: false,
  ppk: false,
  version: "test",
};

async function isolated(run: (directory: string) => Promise<void>) {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "zerocode-ssh-suite-"));
  try {
    await run(root);
  } finally {
    await NodeFSP.rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

function askFromHelper(input: PtySpawnInput, question: string) {
  return new Promise<string>((resolve, reject) => {
    const socket = NodeNet.connect(input.env.ZC_ASK_CHANNEL!);
    socket.setEncoding("utf8");
    socket.once("error", reject);
    let response = "";
    socket.on("data", (chunk) => {
      response += chunk;
    });
    socket.once("end", () => resolve(response));
    socket.write(JSON.stringify([input.env.ZC_ASK_TOKEN, question]) + "\n");
  });
}

describe("SSH workspace", () => {
  it.runIf(windows)("refreshes stale Termius details without invoking the host twice", async () => {
    const result = await run("powershell.exe", [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
${termiusSelection}
$watch = @{ ElapsedMilliseconds = 0 }
function Start-Sleep($Milliseconds) { $watch.ElapsedMilliseconds += $Milliseconds }
$from = @{ label = 'A'; hostname = 'old.test' }
$button = [PSCustomObject]@{ Current = @{ Name = 'B'; IsEnabled = $true }; clicks = 0; refreshes = 0 }
$button | Add-Member ScriptMethod GetCurrentPattern { $this }
$button | Add-Member ScriptMethod Invoke { $this.clicks++ }
$button | Add-Member ScriptMethod TryGetCurrentPattern { param($pattern, $out) $out.Value = $this; $true }
$button | Add-Member ScriptMethod ScrollIntoView { $this.refreshes++ }
function Read-TermiusDetails {
  if (!$button.refreshes) { return $from }
  @{ label = 'B'; hostname = 'build.test'; group = 'Lab' }
}
$row = Select-TermiusCard @{ name = 'B'; label = 'B'; button = $button } $from
"$($row.hostname) $($row.group) $($button.clicks) $($button.refreshes)"
`,
    ]);
    expect(result.stderr).toBe("");
    expect(result.stdout.trim()).toBe("build.test Lab 1 1");
  });

  it("detects the Termius profile without reading its contents and validates only SSH fields", async () => {
    await isolated(async (home) => {
      expect(await hasTermiusProfile(home)).toBe(false);
      await NodeFSP.mkdir(NodePath.join(home, "Termius", "IndexedDB"), { recursive: true });
      expect(await hasTermiusProfile(home)).toBe(true);
    });
    const host = {
      source: "Termius",
      hostname: "build.test",
      label: "Build",
      group: "Team",
      port: 2202,
    };
    const preview = readTermiusPreview(
      JSON.stringify({
        hosts: [
          { ...host, password: "secret", notes: "private" },
          { ...host, port: 0 },
          { ...host, hostname: "-oProxyCommand=bad" },
          { ...host, source: "PuTTY" },
        ],
        skipped: 1,
        truncated: true,
      }),
    );
    expect(preview).toEqual({ hosts: [host], skipped: 4, truncated: true });
    expect(() => readTermiusPreview("invalid output")).toThrow(
      "Could not read the open Termius host list",
    );
    expect(() =>
      readTermiusPreview(
        JSON.stringify({
          hosts: Array.from({ length: 501 }, () => host),
          skipped: 0,
          truncated: false,
        }),
      ),
    ).toThrow();
  });

  it("scans only known session locations and reads PuTTY registry metadata on Windows", async () => {
    await isolated(async (home) => {
      const put = async (path: string, value: string) => {
        const file = NodePath.join(home, path);
        await NodeFSP.mkdir(NodePath.dirname(file), { recursive: true });
        await NodeFSP.writeFile(file, value);
      };
      await put(
        "Documents/MobaXterm/MobaXterm.ini",
        "[Bookmarks_1]\nSubRep=Team\nDB=#109#0%db.test%22%pat%%secret\n",
      );
      await put(
        "termius/sshconfig",
        "Host QA\n  HostName qa.test\n  User jo\n IdentityFile secret",
      );
      await put(
        "Downloads/termius-hosts.csv",
        "address,label,username,password\nstore.test,Files,jo,secret",
      );
      await put("Downloads/unrelated.csv", "address,label,username\nunknown.test,Other,jo");
      await put(
        ".putty/sessions/Sam%20build",
        "HostName=sam@build.test\nPortNumber=2222\nProtocol=ssh\nProxyPassword=secret",
      );
      const signal = new AbortController().signal;
      const unix = await scanSshHosts(signal, { home, windowsSessions: undefined });
      expect(unix.hosts.map((h) => h.hostname)).toEqual([
        "build.test",
        "db.test",
        "qa.test",
        "store.test",
      ]);
      expect(unix.hosts[0]).toMatchObject({ label: "Sam build", port: 2222, username: "sam" });
      expect(JSON.stringify(unix)).not.toContain("secret");
      const win = await scanSshHosts(signal, {
        home,
        windowsSessions: async () => ({
          documents: "",
          hosts: [{ label: "My%20site", hostname: "build.test", port: "2200", username: "alex" }],
        }),
      });
      expect(win.hosts).toHaveLength(4);
      expect(win.hosts[0]).toEqual({
        source: "PuTTY",
        label: "My site",
        hostname: "build.test",
        port: 2200,
        username: "alex",
      });
    });
  });
  it("serializes simultaneous imports, persists one group and rejects invalid batches atomically", async () => {
    await isolated(async (directory) => {
      const workspace = createSshWorkspace({ directory, desktop: false });
      const candidate = {
        source: "Termius",
        hostname: "host.test",
        username: "jo",
        label: "Host",
        port: 2222,
        group: "Lab",
      } as const;
      const action = { type: "importHosts", hosts: [candidate] } as const;
      try {
        const replies = await Promise.all([
          workspace.request("a", action),
          workspace.request("b", action),
        ]);
        expect(replies.map((r) => r.imported)).toEqual([1, 0]);
        const other = { ...candidate, hostname: "other.test" };
        await expect(
          workspace.request("a", {
            type: "importHosts",
            hosts: [other, { ...candidate, port: 0 }],
          }),
        ).rejects.toThrow();
        expect((await workspace.request("a", { type: "sessions" })).sessions).toEqual([]);
      } finally {
        workspace.dispose();
      }
      const next = createSshWorkspace({ directory, desktop: true });
      try {
        const { catalog } = await next.request("c", { type: "catalog" });
        expect(catalog?.capabilities.hostImport).toBe("scan");
        expect(catalog?.groups).toHaveLength(1);
        expect(catalog?.hosts).toEqual([
          expect.objectContaining({
            label: "Host",
            auth: "password",
            groupId: catalog?.groups[0]?.id,
          }),
        ]);
        expect(catalog?.keys).toEqual([]);
      } finally {
        next.dispose();
      }
    });
  });
  it("keeps hosts that a data import put in place while the app was running", async () => {
    await isolated(async (directory) => {
      const workspace = createSshWorkspace({ directory, desktop: true });
      await workspace.request("owner", { type: "saveHost", host });
      const file = NodePath.join(directory, "workspace", "catalog.json");
      const imported = { ...host, id: "imported", label: "Imported server" };
      await NodeFSP.writeFile(file, JSON.stringify({ hosts: [imported], groups: [], keys: [] }));
      await NodeFSP.utimes(file, 1, 1);

      const added = { ...host, id: "added" };
      await workspace.request("owner", { type: "saveHost", host: added });
      const saved = JSON.parse(await NodeFSP.readFile(file, "utf8"));
      expect(saved.hosts.map((item: SshHost) => item.id)).toEqual(["imported", "added"]);
      workspace.dispose();
    });
  });

  it("uses a single executable path for portable OpenSSH, including Git for Windows", async () => {
    await isolated(async (directory) => {
      const relay = await openAskpass(directory, "OpenSSH_10.6p2", async () => null);
      try {
        const launcher = NodePath.join(directory, "askpass");
        expect(relay.env.SSH_ASKPASS).toBe(windows ? launcher.replaceAll("\\", "/") : launcher);
        expect(relay.env.ZC_ASK_NODE).toBe(NodeProcess.execPath);
        expect(relay.env.ZC_ASK_HELPER).toBe(NodePath.join(directory, "askpass.cjs"));
        expect(await NodeFSP.readFile(launcher, "utf8")).toContain('"$ZC_ASK_HELPER" "$@"');
      } finally {
        relay.close();
      }
    });
  });

  it("preserves OpenSSH prompts when the standalone CLI preloads the helper", async () => {
    await isolated(async (directory) => {
      const fixture = NodePath.join(directory, "standalone.cjs");
      await NodeFSP.writeFile(fixture, "require('node:sea').isSea = () => true;");
      const helper = NodePath.join(directory, "askpass.cjs");
      const prompts: string[] = [];
      const relay = await openAskpass(directory, "OpenSSH_for_Windows_9.5p1", async (prompt) => {
        prompts.push(prompt);
        return "example";
      });
      try {
        const question = "Enter passphrase (empty for no passphrase): ";
        if (windows)
          expect(relay.env.SSH_ASKPASS).toBe('"' + NodeProcess.execPath + '" "' + helper + '"');
        const preload = [fixture, helper].map(
          (path) => '--require "' + path.replaceAll("\\", "/") + '"',
        );
        const result = await run(NodeProcess.execPath, [helper, helper, question], {
          cwd: directory,
          env: { ...relay.env, NODE_OPTIONS: preload.join(" ") },
          timeout: 5000,
        });
        expect(prompts).toEqual([question]);
        expect(result.ok).toBe(true);
        expect(result.stdout).toBe("example\n");
      } finally {
        relay.close();
      }
    });
  });

  it("recognizes first-use fingerprints from both OpenSSH prompt formats", () => {
    const fingerprint = "SHA256:" + "x".repeat(43);
    const prompt = (line: string) =>
      "The authenticity of host 'build.example' can't be established.\n" +
      line +
      "\nAre you sure you want to continue connecting (yes/no/[fingerprint])? ";
    expect(firstUseFingerprint(prompt("ED25519 key fingerprint is " + fingerprint + "."))).toBe(
      fingerprint,
    );
    expect(firstUseFingerprint(prompt("ED25519 key fingerprint is: " + fingerprint))).toBe(
      fingerprint,
    );
    expect(
      firstUseFingerprint(prompt("ED25519 key fingerprint is: " + fingerprint + "x")),
    ).toBeUndefined();
    expect(firstUseFingerprint("ED25519 key fingerprint is: " + fingerprint)).toBeUndefined();
    expect(firstUseFingerprint(prompt("Enter password"))).toBeUndefined();
  });

  it("limits required hybrid exchange to supported SSH algorithms", () => {
    const supported = [
      "mlkem768nistp256-sha256",
      "mlkem1024nistp384-sha384",
      "sntrup761x25519-sha512",
    ];
    const kex = [classical, ...supported, "mlkem-unknown"];
    expect(
      securityOptions({ ...host, policy: "require-pq" }, { ...caps, kex }, undefined),
    ).toContain("KexAlgorithms=" + supported.join(","));
  });

  it("enforces the selected algorithm restrictions in OpenSSH", () => {
    const postQuantum = { ...host, policy: "require-pq" as const };
    expect(securityOptions(postQuantum, caps, undefined)).toContain("KexAlgorithms=" + pq);
    expect(() => securityOptions(postQuantum, { ...caps, kex: [classical] }, undefined)).toThrow();
    expect(() => securityOptions({ ...postQuantum, kex: classical }, caps, undefined)).toThrow();
    expect(() =>
      securityOptions({ ...host, policy: "custom", cipher: "invalid" }, caps, undefined),
    ).toThrow();
    const key: SshKey = {
      id: "test",
      name: "Security key",
      algorithm: "mldsa44-ed25519",
      publicKey: "key",
      fingerprint: "fingerprint",
    };
    const strict: SshHost = { ...host, policy: "strict-hybrid", auth: "key", keyId: key.id };
    expect(() => securityOptions(strict, caps, { ...key, algorithm: "ed25519" })).toThrow();
    const restrictions = securityOptions(strict, caps, key);
    const command = "printf '%s' test";
    const args = sshArgs(strict, restrictions, true, command);
    expect(args).toContain("HostKeyAlgorithms=ssh-mldsa44-ed25519");
    expect(args).toContain("PubkeyAcceptedAlgorithms=ssh-mldsa44-ed25519");
    expect(args).toContain("StrictHostKeyChecking=yes");
    expect(args).toContain("IdentitiesOnly=yes");
    expect(args).toContain("IdentityAgent=none");
    expect(args.slice(-3)).toEqual(["--", host.hostname, command]);
  });

  it("only keeps command errors after authentication and drops OpenSSH diagnostics", () => {
    const handshake = "debug1: identity file /private/key\r\nSession banner\r\n";
    expect(commandErrors(handshake)).toBe("");
    expect(
      commandErrors(
        handshake +
          "debug1: Sending command: example\r\n" +
          "debug1: pledge: fork\r\nfile unavailable\ndebug1: Exit status 1\r\n",
      ),
    ).toBe("file unavailable\n");
  });

  it.live("preserves encrypted key ownership when ungrouping hosts, importing and backing up", () =>
    Effect.promise(() =>
      isolated(async (directory) => {
        const workspace = createSshWorkspace({ directory, desktop: true });
        const { request } = workspace;
        const passphrase = "fixture passphrase";
        try {
          const generated = await request("one", {
            type: "generateKey",
            algorithm: "ed25519",
            name: "Deployment",
            passphrase,
          });
          const key = generated.key!;
          expect(key.publicKey).toMatch(/^ssh-ed25519 \S+ Deployment$/);
          expect(key.fingerprint).toMatch(/^SHA256:[\w/+]{43}$/);
          expect(JSON.stringify(generated)).not.toContain(passphrase);
          await request("one", { type: "saveGroup", group: { id: "dev", name: "Development" } });
          await Promise.all(
            ["a", "b"].map((id) =>
              request("one", {
                type: "saveHost",
                host: { ...host, id, auth: "key", keyId: key.id, groupId: "dev" },
              }),
            ),
          );
          const next = await request("one", { type: "deleteGroup", id: "dev" });
          expect(next.catalog?.hosts.map((h) => [h.id, h.keyId, h.groupId])).toEqual([
            ["a", key.id, undefined],
            ["b", key.id, undefined],
          ]);
          await expect(request("one", { type: "deleteKey", id: key.id })).rejects.toThrow();
          await expect(
            request("one", {
              type: "exportKey",
              id: key.id,
              format: "openssh",
              passphrase: "wrong",
            }),
          ).rejects.toThrow();
          const backup = await request("one", {
            type: "exportKey",
            id: key.id,
            format: "openssh",
            passphrase,
          });
          const privateKey = backup.encryptedKey!;
          expect(privateKey).toContain("BEGIN OPENSSH PRIVATE KEY");
          expect(privateKey).not.toContain(passphrase);
          await expect(
            request("one", { type: "saveHost", host: { ...host, notes: privateKey } }),
          ).rejects.toThrow();
          const restored = await request("one", {
            type: "importKey",
            name: "Replacement",
            privateKey,
            passphrase,
            newPassphrase: "a separate passphrase",
          });
          expect(restored.key?.fingerprint).toBe(key.fingerprint);
          expect(restored.key?.id).not.toBe(key.id);
          const metadata = await NodeFSP.readFile(
            NodePath.join(directory, "workspace", "catalog.json"),
            "utf8",
          );
          expect(metadata).not.toContain(passphrase);
          expect(metadata).not.toContain("PRIVATE KEY");
          const reopened = createSshWorkspace({ directory, desktop: false });
          try {
            expect((await reopened.request("one", { type: "catalog" })).catalog?.hosts).toEqual(
              next.catalog?.hosts,
            );
            await expect(
              reopened.request("one", {
                type: "exportKey",
                id: key.id,
                format: "openssh",
                passphrase,
              }),
            ).rejects.toThrow();
            await expect(
              reopened.request("one", {
                type: "importKey",
                name: "Backup",
                privateKey,
                passphrase,
              }),
            ).rejects.toThrow();
          } finally {
            reopened.dispose();
          }
        } finally {
          workspace.dispose();
        }
      }),
    ),
  );

  it.live("binds prompts and output to a live owner, then cancels on revocation", () =>
    Effect.promise(() =>
      isolated(async (directory) => {
        const launched = Promise.withResolvers<PtySpawnInput>();
        const subscribed = Promise.withResolvers<void>();
        const verified = Promise.withResolvers<SshSession>();
        const firstUse = Promise.withResolvers<SshPrompt>();
        const responses: string[] = [];
        const otherEvents: SshEvent[] = [];
        const events: SshEvent[] = [];
        let writeOutput: (data: string) => void = () => {};
        let exit: (event: PtyExitEvent) => void = () => {};
        let killed = false;
        const workspace = createSshWorkspace({
          directory,
          desktop: false,
          spawnPty: async (input) => {
            launched.resolve(input);
            return {
              pid: 1234,
              write: (data) => {
                responses.push(data.toString());
              },
              resize: () => {},
              onData: (callback) => {
                writeOutput = callback;
                return () => {};
              },
              onExit: (callback) => {
                exit = callback;
                subscribed.resolve();
                return () => {};
              },
              kill: () => {
                killed = true;
                exit({ exitCode: 255, signal: null });
              },
            };
          },
        });
        workspace.subscribe("viewer", (event) => otherEvents.push(event));
        workspace.subscribe("owner", (event) => {
          events.push(event);
          if (event.type === "prompt") firstUse.resolve(event.prompt);
          if (event.type === "session" && event.session.status === "connected")
            verified.resolve(event.session);
        });
        try {
          const { request } = workspace;
          const reply = await request("owner", { type: "connect", host, cols: 80, rows: 24 });
          const sessionId = reply.session!.id;
          const input = await launched.promise;
          if (windows) {
            expect(NodePath.basename(input.shell)).toBe("cmd.exe");
            expect(input.args).toEqual([
              "/d",
              "/q",
              "/v:off",
              "/c",
              "ssh.exe",
              "%ZC_SSH_OPTIONS%",
              "2>connection",
            ]);
            expect(input.env.ZC_SSH_OPTIONS).toContain(host.hostname);
            for (const token of ["bad option", "a&b", "x|y", "x>output", "x\r\ny", "x^y", 'x"y']) {
              expect(() =>
                spawnConsole({ ...input, args: [token] }, async () => {
                  throw new Error("unexpected launch");
                }),
              ).toThrow("Unsupported Windows SSH option");
            }
          }
          await subscribed.promise;
          const fingerprint = "SHA256:" + "1".repeat(43);
          const confirmation = askFromHelper(
            input,
            "The authenticity of host 'build.example' can't be established.\nED25519 key fingerprint is " +
              fingerprint +
              ".\nContinue (yes/no)?",
          );
          const prompt = await firstUse.promise;
          expect(prompt.fingerprint).toBe(fingerprint);
          expect((await request("owner", { type: "history", sessionId })).prompts).toEqual([
            prompt,
          ]);
          expect((await request("viewer", { type: "sessions" })).prompts).toEqual([]);
          const answer = { type: "answer" as const, id: prompt.id, sessionId, value: "yes" };
          await expect(request("viewer", answer)).rejects.toThrow();
          await expect(
            request("owner", { type: "write", sessionId, data: "echo bad\n" }),
          ).rejects.toThrow();
          await request("owner", answer);
          expect(await confirmation).toBe("yes\n");
          await expect(request("owner", answer)).rejects.toThrow();
          await NodeFSP.writeFile(NodePath.join(input.cwd, "trusted"), "pinned host");
          await NodeFSP.writeFile(
            NodePath.join(input.cwd, "connection"),
            [
              "debug1: kex: algorithm: " + classical,
              "debug1: kex: host key algorithm: ssh-ed25519",
              "debug1: kex: client->server cipher: " + cipher + " MAC: <implicit>",
              "debug1: kex: server->client cipher: " + cipher + " MAC: <implicit>",
              "debug1: Server host key: ssh-ed25519 " + fingerprint,
              'Authenticated to build.example using "password".',
            ].join("\r\n") + "\r\n",
          );
          const connected = await verified.promise;
          expect(connected).toMatchObject({
            id: sessionId,
            hostKey: "ssh-ed25519",
            fingerprint,
            cipher,
            kex: classical,
          });
          expect(
            await NodeFSP.readFile(trustPath(NodePath.join(directory, "workspace"), host), "utf8"),
          ).toBe("pinned host");
          await expect(
            request("owner", { type: "forgetTrust", hostname: host.hostname, port: host.port }),
          ).rejects.toThrow();
          writeOutput("echo 🌊");
          const reattached = await request("owner", { type: "history", sessionId });
          expect(reattached).toMatchObject({ history: "echo 🌊", historyOffset: 7, prompts: [] });
          expect(events.at(-1)).toMatchObject({ type: "data", offset: 7 });
          await expect(request("viewer", { type: "history", sessionId })).rejects.toThrow();
          await request("owner", { type: "write", sessionId, data: "echo hello\n" });
          expect(responses).toEqual(["echo hello\n"]);
          workspace.closeOwner("owner");
          expect(killed).toBe(true);
          await expect(request("owner", { type: "history", sessionId })).rejects.toThrow();
          expect(otherEvents).toEqual([]);
        } finally {
          workspace.dispose();
        }
      }),
    ),
  );
});
