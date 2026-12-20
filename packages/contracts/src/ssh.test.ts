import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import {
  containsPrivateKey,
  parseSshDestination,
  SshAction,
  SshControlProposal,
  SshProfileProposal,
} from "./ssh.ts";

const isProfile = Schema.is(SshProfileProposal);
const isAction = Schema.is(SshAction);
const isControlProposal = Schema.is(SshControlProposal);
const decodeProfile = Schema.decodeUnknownSync(SshProfileProposal);

describe("SSH destination entry", () => {
  it("extracts only connection fields, preserving an absent port", () => {
    expect(parseSshDestination(" ssh -p 2222 deploy@site.example ")).toEqual({
      hostname: "site.example",
      username: "deploy",
      port: 2222,
    });
    expect(parseSshDestination("user@[2001:db8::1]:8022")).toEqual({
      hostname: "2001:db8::1",
      username: "user",
      port: 8022,
    });
    expect(parseSshDestination("::1")).toEqual({ hostname: "::1" });
    expect(parseSshDestination("work")).toEqual({ hostname: "work" });
  });
  it.each([
    "ssh -o ProxyCommand=foo a",
    "-F",
    "ssh -p 0 site",
    "a@b:65536",
    "u@a;cmd",
    "host\nid",
    "a@b pwd",
    "ssh -p 23 user@h:22",
    "user:secret@example.com",
    "-A",
    "file:///tmp/key",
  ])("rejects %s", (input) => expect(parseSshDestination(input)).toBeNull());
});

describe("SSH inputs", () => {
  it("keeps credential and arbitrary path fields out of profile proposals", () => {
    expect(
      decodeProfile({
        host: "example.org",
        password: "secret",
        privateKey: "secret",
        file: "path",
      }),
    ).toEqual({ host: "example.org" });
    expect(isProfile({ host: "-x" })).toBe(false);
    expect(isAction({ type: "deleteHost", id: "../config" })).toBe(false);
  });
  it("blocks concealed commands and control input", () => {
    for (const command of ["whoami\npwd", "id\u001b[0m", "id\u202erm", "id\u2028pwd", "\0"]) {
      expect(isControlProposal({ action: "execute", command })).toBe(false);
    }
    expect(isControlProposal({ action: "execute", command: "pwd", host: "My server" })).toBe(true);
  });
  it("recognizes private key formats while allowing a public key", () => {
    for (const prefix of [
      "-----BEGIN PRIVATE KEY-----",
      "-----BEGIN OPENSSH PRIVATE KEY-----",
      "-----BEGIN RSA PRIVATE KEY-----",
      "PuTTY-User-Key-File-3: ssh-ed25519",
    ])
      expect(containsPrivateKey(prefix)).toBe(true);
    expect(containsPrivateKey("ssh-ed25519 public user")).toBe(false);
  });
});
