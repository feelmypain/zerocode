import { describe, expect, it } from "vite-plus/test";
import { SshAction, sshImportLimit, type SshHost } from "@zerocode/contracts/ssh";
import * as Schema from "effect/Schema";
import { createSshHostReader, sshImportBytes } from "./sshHostFile.ts";
import { mergeSshHosts, reviewSshHosts } from "./sshHostImport.ts";

const bytes = (text: string) => new TextEncoder().encode(text);
const saved: SshHost = {
  id: "original",
  label: "Build",
  hostname: "build.test",
  port: 22,
  username: "sam",
  groupId: "work",
  auth: "key",
  keyId: "laptop",
  policy: "require-pq",
};

describe("SSH host files", () => {
  it("recognizes compact SSH addresses and skips conflicting ports or embedded passwords", () => {
    const reader = createSshHostReader();
    reader.read(
      bytes(
        "address;group;port\nsam@lab.test:2201;Work;\nuser:password@lab.test;Work;22\nlab.test:22;Work;80",
      ),
      "hosts.csv",
    );
    expect(reader.preview()).toEqual({
      hosts: [
        {
          source: "Termius",
          hostname: "lab.test",
          label: "lab.test",
          username: "sam",
          group: "Work",
          port: 2201,
        },
      ],
      skipped: 2,
      truncated: false,
    });
  });
  it("only imports SSH sessions from UTF-16 PuTTY registry exports, leaving credentials behind", () => {
    const reader = createSshHostReader();
    const registry = [
      "Windows Registry Editor Version 5.00",
      "[HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\Test%20server]",
      '"HostName"="test.example"',
      '"PortNumber"=dword:000008ae',
      '"UserName"="alice"',
      '"Protocol"="ssh"',
      '"ProxyPassword"="secret"',
      '"PublicKeyFile"="secret.ppk"',
      '"RemoteCommand"="secret"',
      "[HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\Default%20Settings]",
      '"HostName"="skip"',
      "[HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\Serial]",
      '"HostName"="skip"',
      '"Protocol"="serial"',
      "[HKEY_CURRENT_USER\\Other\\Sessions\\Foreign]",
      '"HostName"="skip"',
    ].join("\r\n");
    reader.read(
      new Uint8Array(
        new Uint16Array(Array.from("\uFEFF" + registry, (c) => c.charCodeAt(0))).buffer,
      ),
      "sessions.reg",
    );
    expect(reader.preview()).toEqual({
      hosts: [
        {
          source: "PuTTY",
          label: "Test server",
          hostname: "test.example",
          port: 2222,
          username: "alice",
        },
      ],
      skipped: 0,
      truncated: false,
    });
  });
  it("preserves nested MobaXterm folders and ignores unrelated protocols, passwords and other sections", () => {
    const reader = createSshHostReader();
    reader.read(
      bytes(
        [
          "[Bookmarks]",
          "SubRep=",
          "ImgNum=42",
          "Lab=#109#0%[2001:db8::1]%22%<default>%%-1%secret",
          "View=#109#3%desktop%3389%bob",
          "[Bookmarks_2]",
          "SubRep=Team\\Staging",
          "API= #109#0%api.example%2201%jo%%-1#MobaFont%10%0",
          "[Passwords]",
          "secret=#109#0%ignore%22%root%",
        ].join("\r\n"),
      ),
      "team.mxtsessions",
    );
    expect(reader.preview().hosts).toEqual([
      { source: "MobaXterm", label: "Lab", hostname: "2001:db8::1", port: 22 },
      {
        source: "MobaXterm",
        label: "API",
        hostname: "api.example",
        username: "jo",
        port: 2201,
        group: "Team / Staging",
      },
    ]);
  });
  it("does not interpret OpenSSH directives, commands, wildcards or file references", () => {
    const reader = createSshHostReader();
    reader.read(
      bytes(
        [
          "Include secret",
          "Host *",
          "  User shared",
          'Host "Staging API"',
          "  HostName = api.test",
          "  User sam",
          "  Port 2222 # staging",
          "  IdentityFile secret",
          "  LocalCommand secret",
          "Match exec secret",
          "  HostName other",
          "Host skip",
          "  HostName example.test",
          "  ProxyCommand secret",
        ].join("\n"),
      ),
      "sshconfig",
    );
    expect(reader.preview().hosts).toEqual([
      {
        source: "Termius",
        label: "Staging API",
        hostname: "api.test",
        username: "sam",
        port: 2222,
      },
    ]);
  });
  it("handles quoted Termius CSV, drops multiline secrets and rejects invalid metadata", () => {
    const reader = createSshHostReader();
    reader.read(
      bytes(
        [
          "\uFEFFLabel,Address,SSH Port,Username,Group,Password,Private Key",
          '"Build, ""dev""",build.test,2222,dev,Lab,secret,"-----BEGIN OPENSSH PRIVATE KEY-----',
          'not-a-row,private.test,22,root,other,secret,123"',
          "Invalid,host,0,sam,Group",
          "Invalid,-option,22,sam",
          "Invalid,valid,22,bad user",
          "Invalid,valid,22,user,-----BEGIN PRIVATE KEY-----",
          "Invalid,ssh://user:pass@badhost,22,root,Lab",
          "Plain,plain.test,,,,,",
        ].join("\r\n"),
      ),
      "termius.csv",
    );
    expect(reader.preview()).toEqual({
      hosts: [
        {
          source: "Termius",
          label: 'Build, "dev"',
          hostname: "build.test",
          port: 2222,
          username: "dev",
          group: "Lab",
        },
        { source: "Termius", label: "Plain", hostname: "plain.test", port: 22 },
      ],
      skipped: 5,
      truncated: false,
    });
  });
  it("bounds aggregate input and wire batch sizes and rejects private data on the save path", () => {
    const reader = createSshHostReader();
    reader.read(
      bytes("address,user\n" + "test.example,me\n".repeat(sshImportLimit + 1)),
      "hosts.csv",
    );
    expect(reader.preview().hosts).toHaveLength(sshImportLimit);
    expect(reader.preview().truncated).toBe(true);
    const valid = Schema.is(SshAction);
    const hosts = reader.preview().hosts;
    expect(valid({ type: "importHosts", hosts })).toBe(true);
    expect(valid({ type: "importHosts", hosts: [...hosts, hosts[0]] })).toBe(false);
    expect(
      valid({
        type: "importHosts",
        hosts: [{ ...hosts[0], label: "-----BEGIN OPENSSH PRIVATE KEY-----" }],
      }),
    ).toBe(false);
    const other = createSshHostReader();
    other.read(new Uint8Array(sshImportBytes + 1), "too-big.csv");
    expect(other.preview()).toMatchObject({ hosts: [], truncated: true });
  });
});

describe("SSH import review", () => {
  it("allows choosing a different copy after clearing a duplicate without selecting anything silently", () => {
    const hosts = [
      { source: "PuTTY", label: "PC", hostname: "host.test", username: "sam", port: 22 },
      {
        source: "MobaXterm",
        label: "Team PC",
        hostname: "HOST.test",
        username: "sam",
        port: 22,
        group: "Team",
      },
    ] as const;
    const initial = reviewSshHosts([], hosts, "", new Set(), "");
    const clear = initial.toggle(0);
    const review = reviewSshHosts([], hosts, "", clear, "team");
    expect(review.selected).toEqual([]);
    expect(review.rows[0]?.duplicate).toBe(false);
    const next = reviewSshHosts([], hosts, "", review.toggle(1), "");
    expect(next.selected).toEqual([hosts[1]]);
    expect(next.rows[0]?.duplicate).toBe(true);
  });
  it("keeps unique labels through case collisions, existing suffixes and long names", () => {
    const current = { hosts: [saved, { ...saved, id: "another", label: "Build (3)" }], groups: [] };
    const labels = ["Build", "build", "Build (2)", "Build", "a".repeat(256), "a".repeat(256)];
    let id = 0;
    const next = mergeSshHosts(
      current,
      labels.map((label, i) => ({
        source: "Termius",
        label,
        hostname: "host" + i,
        port: 22,
        username: "sam",
      })),
      () => String(++id),
    );
    expect(next.hosts.slice(2).map((h) => h.label)).toEqual([
      "Build (2)",
      "build (4)",
      "Build (2) (2)",
      "Build (5)",
      "a".repeat(256),
      "a".repeat(252) + " (2)",
    ]);
  });
  it("resolves optional usernames, filters rows without changing selections and never modifies existing profiles", () => {
    const candidates = [
      { source: "PuTTY", label: "Already here", hostname: "BUILD.test", port: 22, group: "Other" },
      { source: "Termius", label: "Build", hostname: "build.test", port: 2222, group: "Work" },
      { source: "MobaXterm", label: "Copy", hostname: "build.test", port: 2222, username: "sam" },
      {
        source: "PuTTY",
        label: "DB",
        hostname: "db.test",
        port: 22,
        username: "bob",
        group: "Unselected",
      },
    ] as const;
    const excluded = new Set([3]);
    const before = reviewSshHosts([saved], candidates, "", excluded, "");
    expect(before.rows.map((r) => r.missing)).toEqual([true, true, false, false]);
    const { rows, selected } = reviewSshHosts([saved], candidates, "sam", excluded, "work");
    expect(rows).toHaveLength(1);
    expect(selected).toEqual([{ ...candidates[1], username: "sam" }]);
    let counter = 0;
    const id = () => String(++counter);
    const current = { hosts: [saved], groups: [{ id: "work", name: "Work" }] };
    const next = mergeSshHosts(current, selected, id);
    expect(next.groups).toEqual(current.groups);
    expect(next.hosts).toEqual([
      saved,
      {
        id: "1",
        label: "Build (2)",
        hostname: "build.test",
        port: 2222,
        username: "sam",
        groupId: "work",
        auth: "password",
        policy: "auto",
      },
    ]);
    expect(mergeSshHosts(next, selected, id)).toEqual(next);
    expect(current.hosts).toEqual([saved]);
  });
});
