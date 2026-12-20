import type { SshClient } from "@zerocode/client-runtime/ssh";
import type { SshCatalog, SshEvent, SshHost, SshReply, SshSession } from "@zerocode/contracts/ssh";
import { describe, expect, it, vi } from "vite-plus/test";
import { streamSshTerminal } from "./sshTerminalOutput";
import {
  checkSshHost,
  freshSshOutput,
  groupSshHosts,
  resolveAddress,
  sshAddress,
  upsertSshSession,
} from "./sshWorkspace.logic";

const host: SshHost = {
  id: "store",
  hostname: "192.0.2.3",
  username: "sam",
  label: "Store",
  auth: "password",
  port: 22,
  policy: "auto",
};
const draft = { ...host, port: "22" };
const catalog: SshCatalog = {
  groups: [{ id: "g", name: "Team" }],
  hosts: [host],
  keys: [
    {
      id: "existing",
      name: "Work",
      algorithm: "ed25519",
      fingerprint: "SHA256:fixture",
      publicKey: "ssh-ed25519 test",
    },
  ],
  capabilities: {
    keyTypes: ["ed25519"],
    kex: ["curve25519-sha256"],
    ciphers: ["aes128-gcm@openssh.com"],
    agent: false,
    ppk: false,
    version: "test",
  },
};
describe("SSH host editor", () => {
  it("extracts a pasted address without retaining the command and preserves unrelated fields", () => {
    const parsed = resolveAddress({
      ...draft,
      hostname: "ssh -p 2222 deploy@[2001:db8::1]",
      favorite: true,
    });
    expect(parsed).toMatchObject({
      hostname: "2001:db8::1",
      username: "deploy",
      port: "2222",
      label: "Store",
      favorite: true,
    });
    const result = checkSshHost(parsed, catalog);
    expect(result).toMatchObject({ hostname: "2001:db8::1", port: 2222 });
    if (typeof result === "string") throw new Error(result);
    expect(sshAddress(result)).toBe("deploy@[2001:db8::1]:2222");
  });
  it("defaults the port and name and strips an unused identity and restrictions", () => {
    expect(
      checkSshHost(
        { ...draft, label: "", port: "", keyId: "existing", kex: "curve25519-sha256" },
        catalog,
      ),
    ).toEqual({ ...host, label: host.hostname });
  });
  it.each([
    { hostname: "ssh host uptime" },
    { hostname: "ssh -i path user@host" },
    { hostname: "host\nexit" },
    { username: "" },
    { port: "0" },
    { port: "1e2" },
    { port: "65536" },
    { groupId: "deleted" },
    { notes: "-----BEGIN OPENSSH PRIVATE KEY-----" },
    { policy: "custom", cipher: "unavailable" },
    { policy: "require-pq" },
    { auth: "auto" },
    { auth: "key", keyId: "from_elsewhere" },
  ] as const)("rejects an invalid or unavailable choice %o", (fields) => {
    expect(typeof checkSshHost({ ...draft, ...fields }, catalog)).toBe("string");
  });
  it("allows hybrid key exchange with an ordinary sign-in key and fails closed under strict hybrid", () => {
    const options = {
      ...catalog,
      capabilities: {
        ...catalog.capabilities,
        kex: ["mlkem768x25519-sha256"],
        keyTypes: ["ed25519", "mldsa44-ed25519"],
      },
    };
    const signed = { ...draft, auth: "key", keyId: "existing" } as const;
    expect(checkSshHost({ ...signed, policy: "require-pq" }, options)).toMatchObject({
      policy: "require-pq",
    });
    expect(typeof checkSshHost({ ...signed, policy: "strict-hybrid" }, options)).toBe("string");
    expect(
      checkSshHost(
        { ...signed, policy: "strict-hybrid" },
        { ...options, keys: options.keys.map((key) => ({ ...key, algorithm: "mldsa44-ed25519" })) },
      ),
    ).toMatchObject({ policy: "strict-hybrid" });
  });
  it.each(["mlkem768nistp256-sha256", "mlkem1024nistp384-sha384"])(
    "recognizes %s as hybrid when supported by the machine",
    (algorithm) => {
      const capabilities = { ...catalog.capabilities, kex: [algorithm] };
      expect(
        checkSshHost({ ...draft, policy: "require-pq" }, { ...catalog, capabilities }),
      ).toMatchObject({
        policy: "require-pq",
      });
    },
  );
  it("groups favorites and recent hosts, keeping unmatched group references accessible", () => {
    const hosts = [
      { ...host, id: "old", groupId: "g", lastUsedAt: "2026-01-01" },
      { ...host, id: "new", groupId: "g", lastUsedAt: "2026-02-01" },
      { ...host, id: "pin", groupId: "g", favorite: true },
      { ...host, id: "orphan", groupId: "deleted", keyId: "existing", notes: "archive" },
    ];
    const grouped = groupSshHosts({ ...catalog, hosts }, "team");
    expect(grouped.map((item) => item.hosts.map((x) => x.id))).toEqual([["pin", "new", "old"]]);
    expect(groupSshHosts({ ...catalog, hosts }, "Archive")).toEqual([{ hosts: [hosts[3]] }]);
  });
});

describe("SSH session lifecycle", () => {
  it("ignores late snapshots after sign-in and exit", () => {
    const session: SshSession = { host, id: "s", status: "connected" };
    const connected = [session];
    expect(upsertSshSession(connected, { ...session, status: "connecting" })).toBe(connected);
    const exited = upsertSshSession(connected, { ...session, status: "exited" });
    expect(upsertSshSession(exited, session)).toBe(exited);
  });
  it("keeps live sessions while bounding closed tabs to the terminal history retained by the server", () => {
    const active: SshSession = { host, id: "live", status: "connected" };
    let sessions: readonly SshSession[] = [active];
    for (let i = 0; i < 20; i++)
      sessions = upsertSshSession(sessions, { host, id: String(i), status: "exited" });
    expect(sessions).toHaveLength(13);
    expect(sessions[0]).toBe(active);
    expect(sessions[1]?.id).toBe("8");
  });
  it("consumes end offsets as UTF-16 counts and detects missing output", () => {
    expect(freshSshOutput(30, "ok🖥", 32)).toEqual({ data: "🖥", end: 32 });
    expect(freshSshOutput(32, "ok", 30)).toEqual({ data: "", end: 32 });
    expect(freshSshOutput(30, "ok", 33)).toBeNull();
  });
  it("subscribes before replay, never duplicates overlapping data, and repairs gaps from bounded history", async () => {
    const snapshot = Promise.withResolvers<SshReply>();
    const recovered = Promise.withResolvers<SshReply>();
    const request = vi
      .fn<SshClient["request"]>()
      .mockReturnValueOnce(snapshot.promise)
      .mockReturnValueOnce(recovered.promise);
    const outputs = new Set<(event: Extract<SshEvent, { type: "data" }>) => void>();
    const push = (data: string, offset: number, sessionId = "s") => {
      for (const receive of outputs) receive({ type: "data", sessionId, data, offset });
    };
    let text = "";
    const stop = streamSshTerminal({ request, subscribe: () => () => {} }, "s", outputs, {
      resetAndWrite: (data) => {
        text = data;
      },
      write: (data) => {
        text += data;
      },
      fail: vi.fn(),
    });
    push("abc", 103);
    push("cde", 105);
    snapshot.resolve({ history: "abc", historyOffset: 103 });
    await snapshot.promise;
    expect(text).toBe("abcde");
    push("elsewhere", 114, "another");
    push("gh", 108);
    expect(request).toHaveBeenCalledTimes(2);
    recovered.resolve({ history: "fgh", historyOffset: 108 });
    await recovered.promise;
    push("!", 109);
    expect(text).toBe("fgh!");
    stop();
    expect(outputs.size).toBe(0);
    push("ignored", 116);
    expect(text).toBe("fgh!");
  });
});
