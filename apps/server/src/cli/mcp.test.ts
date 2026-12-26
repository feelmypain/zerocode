import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NetService from "@zerocode/shared/Net";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import {
  CLOUD_ENDPOINT_RUNTIME_CONFIG,
  CLOUD_LINK_REVOKED,
  CLOUD_LINKED_USER_ID,
} from "../cloud/config.ts";
import * as ServerConfig from "../config.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
  type PersistedServerRuntimeState,
} from "../serverRuntimeState.ts";
import { mcpCommand } from "./mcp.ts";

const layerCli = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer);

const printedUrl = Effect.fn("printedUrl")(function* (input: {
  readonly host?: string;
  readonly addresses?: Pick<PersistedServerRuntimeState, "connectTunnel" | "quickTunnelUrl">;
  readonly secrets?: ReadonlyArray<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "zerocode-mcp-url-" });
  const state = yield* makePersistedServerRuntimeState({
    config: { host: input.host ?? "127.0.0.1", privateNetworkOnly: false, devUrl: undefined },
    port: 3_773,
  });
  yield* persistServerRuntimeState({
    path: path.join(baseDir, "userdata", "server-runtime.json"),
    state: { ...state, ...input.addresses },
  });
  yield* Effect.gen(function* () {
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    for (const name of input.secrets ?? []) {
      yield* secrets.set(name, new TextEncoder().encode("value"));
    }
  }).pipe(
    Effect.provide(
      ServerSecretStore.layer.pipe(Layer.provide(ServerConfig.layerTest(baseDir, baseDir))),
    ),
  );
  yield* Command.runWith(mcpCommand, { version: "0.0.0" })([
    "url",
    "--json",
    "--base-dir",
    baseDir,
  ]);
  return JSON.parse(String((yield* TestConsole.logLines).at(-1))) as {
    readonly url: string;
    readonly connect: boolean;
  };
}, Effect.scoped);

it.layer(layerCli)("zerocode mcp url", (it) => {
  const linked = [CLOUD_LINKED_USER_ID, CLOUD_ENDPOINT_RUNTIME_CONFIG];
  const connectTunnel = {
    pid: process.pid,
    hostname: "machine.example.com",
    unreachable: false,
  };
  const local = { url: "http://127.0.0.1:3773/mcp", connect: false };

  it.effect("prints the address agents can reach", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* printedUrl({}), local);
      assert.deepStrictEqual(
        yield* printedUrl({ addresses: { quickTunnelUrl: "https://quick.example.com" } }),
        { url: "https://quick.example.com/mcp", connect: false },
      );
      assert.deepStrictEqual(yield* printedUrl({ addresses: { connectTunnel }, secrets: linked }), {
        url: "https://machine.example.com/mcp",
        connect: true,
      });
    }),
  );

  it.effect("skips a ZeroCode Connect address that no longer works", () =>
    Effect.gen(function* () {
      const revoked = [...linked, CLOUD_LINK_REVOKED];
      assert.deepStrictEqual(
        yield* printedUrl({ addresses: { connectTunnel }, secrets: revoked }),
        local,
      );
      assert.deepStrictEqual(
        yield* printedUrl({
          addresses: { connectTunnel: { ...connectTunnel, pid: 2 ** 30 } },
          secrets: linked,
        }),
        local,
      );
    }),
  );

  it.effect("refuses a plain HTTP address on the network", () =>
    Effect.gen(function* () {
      const error = yield* printedUrl({ host: "192.168.1.20" }).pipe(Effect.flip);
      assert.include(String((error as { userMessage?: string }).userMessage), "requires HTTPS");
    }),
  );
});
