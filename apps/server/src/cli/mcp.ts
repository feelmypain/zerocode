import { isLocalLoopbackHost } from "@zerocode/shared/hostClassification";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as References from "effect/References";
import { Command, GlobalFlag } from "effect/cli";
import * as CliError from "effect/cli/CliError";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import {
  CLOUD_ENDPOINT_RUNTIME_CONFIG,
  CLOUD_LINK_REVOKED,
  CLOUD_LINKED_USER_ID,
} from "../cloud/config.ts";
import * as ServerConfig from "../config.ts";
import { isProcessAlive, readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";
import { jsonFlag, printJson } from "./thread.ts";

// A revoked link can still have a live connector.
const hasManagedLink = Effect.fn("cli.mcp.hasManagedLink")(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  return (
    Option.isSome(yield* secrets.get(CLOUD_LINKED_USER_ID)) &&
    Option.isSome(yield* secrets.get(CLOUD_ENDPOINT_RUNTIME_CONFIG)) &&
    Option.isNone(yield* secrets.get(CLOUD_LINK_REVOKED))
  );
});

const mcpUrlCommand = Command.make("url", {
  ...projectLocationFlags,
  json: jsonFlag,
}).pipe(
  Command.withDescription("Print the MCP URL of the running server on this machine."),
  Command.withHandler(
    Effect.fn("cli.mcp.url")(function* (flags) {
      const config = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel, {
        quietLogs: true,
      });
      const running = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath).pipe(
        Effect.provideService(References.MinimumLogLevel, "None"),
      );
      if (Option.isNone(running)) {
        return yield* new CliError.UserError({
          cause: "server-not-running",
          userMessage: `No running ZeroCode server uses ${config.baseDir}. Start ZeroCode, then retry.`,
        });
      }
      const { origin, connectTunnel, quickTunnelUrl } = running.value;
      const tunnel =
        connectTunnel !== undefined &&
        isProcessAlive(connectTunnel.pid) &&
        (yield* hasManagedLink().pipe(
          Effect.provide(ServerSecretStore.layer.pipe(Layer.provide(ServerConfig.layer(config)))),
        ))
          ? connectTunnel
          : undefined;
      const base = new URL(
        tunnel === undefined ? (quickTunnelUrl ?? origin) : `https://${tunnel.hostname}`,
      );
      const loopback = isLocalLoopbackHost(base.hostname);
      if (base.protocol !== "https:" && !loopback) {
        return yield* new CliError.UserError({
          cause: "no-mcp-url",
          userMessage:
            "MCP sign-in requires HTTPS or localhost. Turn on ZeroCode Connect and retry.",
        });
      }
      if (loopback) {
        yield* Console.error(
          "Only agents on this machine can reach this URL. Turn on ZeroCode Connect for hosted agents.",
        );
      } else if (tunnel?.unreachable) {
        yield* Console.error(
          "ZeroCode Connect is unreachable. This URL will work when it recovers.",
        );
      }
      const url = `${base.origin}/mcp`;
      yield* flags.json ? printJson({ url, connect: tunnel !== undefined }) : Console.log(url);
    }),
  ),
);

export const mcpCommand = Command.make("mcp").pipe(
  Command.withDescription("Connect outside agents to this environment over MCP."),
  Command.withSubcommands([mcpUrlCommand]),
);
