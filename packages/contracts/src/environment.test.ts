import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  ExecutionEnvironmentDescriptor,
  serverSupportsProjectMemory,
  serverSupportsThreadHistoryClear,
} from "./environment.ts";

const decodeDescriptor = Schema.decodeUnknownSync(ExecutionEnvironmentDescriptor);

const descriptor = {
  environmentId: "environment-1",
  label: "Local",
  platform: { os: "darwin", arch: "arm64" },
  serverVersion: "0.0.32",
  capabilities: { repositoryIdentity: true },
} as const;

describe("ExecutionEnvironmentDescriptor", () => {
  it("decodes old, recognized and future manual installation descriptors", () => {
    expect(decodeDescriptor(descriptor).capabilities.serverInstallation).toBeUndefined();
    for (const installation of [
      { kind: "npx" },
      { kind: "npm-global", prefix: "/opt/node" },
      { kind: "zerocode-launcher", launcher: "/opt/bin/zerocode", baseDir: "/data/zerocode" },
    ]) {
      expect(
        decodeDescriptor({
          ...descriptor,
          capabilities: { ...descriptor.capabilities, serverInstallation: installation },
        }).capabilities.serverInstallation,
      ).toEqual(installation);
    }
    const spaced = {
      kind: "zerocode-launcher",
      launcher: "/opt/bin/zerocode ",
      baseDir: " /data/zerocode ",
    };
    expect(
      decodeDescriptor({
        ...descriptor,
        capabilities: { ...descriptor.capabilities, serverInstallation: spaced },
      }).capabilities.serverInstallation,
    ).toEqual(spaced);
    for (const installation of [
      { kind: "future-manager" },
      { kind: "npm-global" },
      { kind: "zerocode-launcher", launcher: "zerocode" },
    ]) {
      expect(
        decodeDescriptor({
          ...descriptor,
          capabilities: { ...descriptor.capabilities, serverInstallation: installation },
        }).capabilities.serverInstallation,
      ).toBeUndefined();
    }
  });

  it("gates threadHistoryClear and projectMemory against older servers", () => {
    const legacy = decodeDescriptor({
      ...descriptor,
      serverVersion: "0.2.8",
      databaseMigration: 120,
    });
    expect(serverSupportsThreadHistoryClear(legacy)).toBe(false);
    expect(serverSupportsProjectMemory(legacy)).toBe(false);
    const legacyWithoutMigration = decodeDescriptor({ ...descriptor, serverVersion: "0.2.8" });
    expect(serverSupportsThreadHistoryClear(legacyWithoutMigration)).toBe(false);
    expect(serverSupportsProjectMemory(legacyWithoutMigration)).toBe(false);
    expect(serverSupportsThreadHistoryClear(null)).toBe(false);
    expect(serverSupportsProjectMemory(undefined)).toBe(false);

    const v029 = decodeDescriptor({ ...descriptor, databaseMigration: 121 });
    expect(serverSupportsThreadHistoryClear(v029)).toBe(true);
    expect(serverSupportsProjectMemory(v029)).toBe(true);

    const v029WithoutMigration = decodeDescriptor({ ...descriptor, serverVersion: "0.2.9" });
    expect(serverSupportsThreadHistoryClear(v029WithoutMigration)).toBe(true);
    expect(serverSupportsProjectMemory(v029WithoutMigration)).toBe(true);

    const explicit = decodeDescriptor({
      ...descriptor,
      capabilities: {
        ...descriptor.capabilities,
        threadHistoryClear: true,
        projectMemory: true,
      },
    });
    expect(serverSupportsThreadHistoryClear(explicit)).toBe(true);
    expect(serverSupportsProjectMemory(explicit)).toBe(true);
  });
});
