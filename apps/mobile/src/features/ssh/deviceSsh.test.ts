import type { SshConnectOptions, SshShellEvents } from "@osuki-dev/react-native-ssh";
import type { SshEvent, SshHost, SshPrompt } from "@zerocode/contracts/ssh";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { DeviceSshClient } from "./deviceSsh";
import { publicKeyInstallCommand } from "./deviceSshStore";

const mocks = vi.hoisted(() => ({
  version: vi.fn(() => "mock"),
  sequence: 0,
  metadata: new Map<string, string>(),
  secure: new Map<string, string>(),
  setSecure: vi.fn((key: string, value: string, _options: unknown) => {
    mocks.secure.set(key, value);
  }),
  write: vi.fn(),
  resize: vi.fn(),
  exec: vi.fn(async () => ({ exitCode: 0 })),
  connect: vi.fn<(config: SshConnectOptions) => Promise<unknown>>(),
  channels: [] as SshShellEvents[],
  fingerprint: "SHA256:" + "a".repeat(43),
  authenticated: vi.fn(),
  publicKey: "ssh-ed25519 YWJj public-comment",
  privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nprivate-test-fixture",
}));
vi.mock("@osuki-dev/react-native-ssh", () => ({
  connect: mocks.connect,
  nativeVersion: mocks.version,
  SshError: { is: () => false },
  generateKeyPair: async () => ({
    publicKey: mocks.publicKey,
    privateKey: mocks.privateKey,
    fingerprint: "test-identity",
  }),
  inspectPrivateKey: () => ({
    publicKey: mocks.publicKey,
    fingerprint: "test-identity",
    encrypted: false,
  }),
}));
vi.mock("expo-sqlite/kv-store", () => ({
  default: {
    getItemAsync: async (key: string) => mocks.metadata.get(key) ?? null,
    setItemAsync: async (key: string, value: string) => {
      mocks.metadata.set(key, value);
    },
  },
}));
vi.mock("expo-secure-store", () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 42,
  getItemAsync: async (key: string) => mocks.secure.get(key) ?? null,
  setItemAsync: mocks.setSecure,
  deleteItemAsync: async (key: string) => {
    mocks.secure.delete(key);
  },
}));
vi.mock("expo-crypto", () => ({
  randomUUID: () => "fixture-" + ++mocks.sequence,
  CryptoDigestAlgorithm: { SHA256: "sha256" },
  digestStringAsync: async (_algorithm: string, value: string) => value,
}));
vi.mock("../../lib/protectedData", () => ({ whenProtectedDataAvailable: async () => {} }));
vi.mock("../../i18n/messages", () => ({ m: (text: string) => text }));
vi.mock("gt-react-native", () => ({ msg: (text: string) => text }));

const host: SshHost = {
  id: "server",
  hostname: "host.example",
  port: 22,
  username: "alice",
  label: "Server",
  auth: "password",
  policy: "auto",
};
const connect = (client: DeviceSshClient, profile = host) =>
  client.request({ type: "connect", host: profile, cols: 80, rows: 24 });
function next<T>(client: DeviceSshClient, pick: (event: SshEvent) => T | undefined) {
  return new Promise<T>((resolve) => {
    const stop = client.subscribe((event) => {
      const value = pick(event);
      if (value === undefined) return;
      stop();
      resolve(value);
    });
  });
}
const prompt = (client: DeviceSshClient) =>
  next(client, (event) => (event.type === "prompt" ? event.prompt : undefined));
const status = (client: DeviceSshClient, status: "connected" | "exited") =>
  next(client, (event) =>
    event.type === "session" && event.session.status === status ? event.session : undefined,
  );
const answer = (client: DeviceSshClient, prompt: SshPrompt, value: string | null) =>
  client.request({ type: "answer", id: prompt.id, sessionId: prompt.sessionId, value });

async function open(client: DeviceSshClient, command?: string) {
  const password = prompt(client);
  await client.request({ type: "connect", host, cols: 80, rows: 24, command });
  const challenge = await password;
  const trust = prompt(client);
  await answer(client, challenge, "password-for-test");
  const ready = status(client, "connected");
  await answer(client, await trust, "yes");
  return ready;
}
beforeEach(() => {
  vi.clearAllMocks();
  mocks.metadata.clear();
  mocks.secure.clear();
  mocks.channels.length = 0;
  mocks.fingerprint = "SHA256:" + "a".repeat(43);
  mocks.connect.mockImplementation(async (options) => {
    const trusted = await options.verifyHostKey({
      algorithm: "ssh-ed25519",
      fingerprint: mocks.fingerprint,
      publicKey: "YWJj",
    });
    if (!trusted) throw new Error("Rejected");
    mocks.authenticated(options.auth.type);
    return {
      disconnect: async () => {},
      exec: mocks.exec,
      openShell: async (_options: unknown, channel: SshShellEvents) => {
        mocks.channels.push(channel);
        return { write: mocks.write, resize: mocks.resize, close: async () => {} };
      },
    };
  });
});
afterEach(() => vi.useRealTimers());

describe("device SSH", () => {
  it("imports reviewed hosts locally without scanning, connecting or storing credentials", async () => {
    const client = new DeviceSshClient();
    const imported = {
      source: "MobaXterm",
      label: "Test",
      hostname: "host.test",
      port: 22,
      username: "dev",
      group: "Team",
    } as const;
    const action = { type: "importHosts", hosts: [imported] } as const;
    const { catalog, imported: count } = await client.request(action);
    expect(count).toBe(1);
    expect(catalog?.capabilities.hostImport).toBe("file");
    expect(catalog?.groups).toEqual([{ id: expect.any(String), name: "Team" }]);
    expect(catalog?.hosts).toEqual([
      expect.objectContaining({
        groupId: catalog?.groups[0]?.id,
        auth: "password",
        policy: "auto",
      }),
    ]);
    expect((await new DeviceSshClient().request(action)).imported).toBe(0);
    await expect(client.request({ type: "scanHosts" })).rejects.toThrow();
    await expect(client.request({ type: "scanTermius" })).rejects.toThrow();
    await expect(
      client.request({
        type: "importHosts",
        hosts: [{ ...imported, group: "-----BEGIN PRIVATE KEY-----" }],
      }),
    ).rejects.toThrow();
    expect(mocks.connect).not.toHaveBeenCalled();
    expect(mocks.secure.size).toBe(0);
  });
  it("fails before creating a sign-in prompt if native SSH is missing, but still allows cleanup", async () => {
    const client = new DeviceSshClient();
    const established = await open(client);
    const listener = vi.fn();
    client.subscribe(listener);
    mocks.version.mockImplementationOnce(() => {
      throw new Error("Missing native library");
    });
    await expect(connect(client)).rejects.toThrow("does not support direct SSH");
    expect(listener).not.toHaveBeenCalled();
    expect((await client.request({ type: "sessions" })).sessions).toHaveLength(1);
    await client.request({ type: "disconnect", sessionId: established.id });
    expect((await client.request({ type: "sessions" })).sessions).toHaveLength(0);
  });
  it("keeps a one-off command read-only even while the channel is open", async () => {
    const client = new DeviceSshClient();
    const session = await open(client, "pwd");
    expect(session.oneOff).toBe(true);
    await expect(
      client.request({ type: "write", sessionId: session.id, data: "unexpected" }),
    ).rejects.toThrow();
    expect(mocks.write).not.toHaveBeenCalled();
  });
  it("binds protected answers to a session and challenge and verifies before authentication", async () => {
    const client = new DeviceSshClient();
    const password = prompt(client);
    await connect(client);
    const challenge = await password;
    expect(challenge.kind).toBe("password");
    await expect(answer(client, { ...challenge, sessionId: "other" }, "wrong")).rejects.toThrow();
    const trust = prompt(client);
    await answer(client, challenge, "secret");
    await expect(answer(client, challenge, "secret")).rejects.toThrow();
    const auth = await trust;
    expect(auth.fingerprint).toBe(mocks.fingerprint);
    expect(mocks.authenticated).not.toHaveBeenCalled();
    const done = status(client, "connected");
    await answer(client, auth, "yes");
    const { id } = await done;
    expect(mocks.authenticated).toHaveBeenCalledOnce();
    expect(JSON.stringify([...mocks.metadata, ...mocks.secure])).not.toContain("secret");
    await client.request({ type: "write", sessionId: id, data: "echo hi\r" });
    expect(mocks.write).toHaveBeenCalledWith("echo hi\r");
    await client.request({ type: "resize", sessionId: id, cols: 40, rows: 10 });
    expect(mocks.resize).toHaveBeenCalledWith(40, 10);
    await expect(
      client.request({ type: "forgetTrust", hostname: host.hostname, port: host.port }),
    ).rejects.toThrow();
    await client.request({ type: "disconnect", sessionId: id });
    await expect(
      client.request({ type: "write", sessionId: id, data: "replay" }),
    ).rejects.toThrow();
    mocks.fingerprint = "SHA256:" + "b".repeat(43);
    const nextPassword = prompt(client);
    const exited = status(client, "exited");
    await connect(client);
    await answer(client, await nextPassword, "other");
    expect((await exited).message).toContain("identity changed");
    expect(mocks.authenticated).toHaveBeenCalledOnce();
    await client.request({ type: "forgetTrust", hostname: host.hostname, port: host.port });
    await open(client);
    expect(mocks.authenticated).toHaveBeenCalledTimes(2);
  });
  it("cancels stale prompts without opening a transport", async () => {
    vi.useFakeTimers();
    const client = new DeviceSshClient();
    const asked = prompt(client);
    await connect(client);
    const challenge = await asked;
    const exited = status(client, "exited");
    await vi.advanceTimersByTimeAsync(120_000);
    expect((await exited).status).toBe("exited");
    await expect(answer(client, challenge, "secret")).rejects.toThrow();
    expect(mocks.connect).not.toHaveBeenCalled();
  });
  it("does not pin rejected trust or reuse a pin on another port", async () => {
    const client = new DeviceSshClient();
    await open(client);
    const password = prompt(client);
    await connect(client, { ...host, port: 2222 });
    const challenge = await password;
    const trust = prompt(client);
    await answer(client, challenge, "secret");
    const firstUse = await trust;
    expect(firstUse.kind).toBe("trust");
    await answer(client, firstUse, null);
    expect(mocks.authenticated).toHaveBeenCalledOnce();
    expect(mocks.secure.size).toBe(1);
  });
  it("keeps key material only in protected storage and preserves key references on ungroup", async () => {
    const client = new DeviceSshClient();
    const result = await client.request({
      type: "generateKey",
      algorithm: "ed25519",
      name: "Test",
      passphrase: "only-this-attempt",
    });
    const key = result.key!;
    expect(JSON.stringify(result)).not.toContain(mocks.privateKey);
    expect(mocks.setSecure).toHaveBeenCalledWith(
      "zerocode.ssh.key." + key.id,
      expect.stringContaining("PRIVATE KEY"),
      { keychainAccessible: 42 },
    );
    await client.request({ type: "saveGroup", group: { id: "work", name: "Work" } });
    await client.request({
      type: "saveHost",
      host: { ...host, auth: "key", keyId: key.id, groupId: "work" },
    });
    const ungrouped = await client.request({ type: "deleteGroup", id: "work" });
    expect(ungrouped.catalog?.hosts[0]).toMatchObject({ keyId: key.id, auth: "key" });
    expect(ungrouped.catalog?.hosts[0]?.groupId).toBeUndefined();
    expect(JSON.stringify([...mocks.metadata])).not.toContain("PRIVATE KEY");
    expect(JSON.stringify([...mocks.secure])).not.toContain("only-this-attempt");
    await expect(client.request({ type: "deleteKey", id: key.id })).rejects.toThrow();
    await expect(
      client.request({ type: "exportKey", id: key.id, format: "openssh", passphrase: "abc" }),
    ).rejects.toThrow();
    await client.request({ type: "deleteHost", id: host.id });
    await client.request({ type: "deleteKey", id: key.id });
    expect(mocks.secure.size).toBe(0);
  });
  it("refuses unsupported policies, RSA and secrets in public fields", async () => {
    const client = new DeviceSshClient();
    for (const policy of ["strict-hybrid", "require-pq", "custom"] as const) {
      await expect(connect(client, { ...host, policy })).rejects.toThrow();
    }
    await expect(connect(client, { ...host, auth: "auto" })).rejects.toThrow();
    await expect(
      client.request({ type: "saveHost", host: { ...host, notes: mocks.privateKey } }),
    ).rejects.toThrow();
    await expect(
      client.request({
        type: "generateKey",
        algorithm: "rsa-3072",
        name: "test",
        passphrase: "secret",
      }),
    ).rejects.toThrow();
    expect(mocks.connect).not.toHaveBeenCalled();
  });
  it("bounds history, decodes split UTF-8 and ignores late data", async () => {
    const client = new DeviceSshClient();
    const session = await open(client);
    const channel = mocks.channels[0]!;
    const encode = new TextEncoder();
    const text = encode.encode("界");
    channel.onData(encode.encode("x".repeat(140000)).buffer);
    channel.onData(text.slice(0, 2).buffer);
    channel.onData(text.slice(2).buffer);
    channel.onClosed?.(7);
    channel.onData(encode.encode("late").buffer);
    const reply = await client.request({ type: "history", sessionId: session.id });
    expect(reply.history).toHaveLength(128 * 1024);
    expect(reply.history?.at(-1)).toBe("界");
    expect(reply.historyOffset).toBe(140001);
    expect(reply.session?.exitCode).toBe(7);
  });
  it("does not evaluate a key comment and verifies a second key-only login", async () => {
    expect(publicKeyInstallCommand("ssh-ed25519 YWJj '$(ignored)'")).not.toContain("ignored");
    expect(() => publicKeyInstallCommand("ssh-ed25519 YWJj\ninjected")).toThrow();
    const client = new DeviceSshClient();
    const { id } = await open(client);
    const { key } = await client.request({
      type: "importKey",
      name: "Work",
      privateKey: mocks.privateKey,
      passphrase: "",
    });
    await client.request({ type: "installKey", sessionId: id, keyId: key!.id });
    expect(mocks.exec).toHaveBeenCalledOnce();
    expect(mocks.authenticated.mock.calls).toEqual([["password"], ["privateKey"]]);
    expect(mocks.channels).toHaveLength(1);
    expect((await client.request({ type: "history", sessionId: id })).session?.status).toBe(
      "connected",
    );
  });
});
