import {
  AuthSettingsWriteScope,
  type AuthSessionState,
  EnvironmentId,
  type ServerConfig,
  WS_METHODS,
} from "@zerocode/contracts";
import {
  DEFAULT_DISCORD_RPC_SETTINGS,
  DEFAULT_DISCORD_RPC_STATUS,
  type DiscordRpcPresenceContext,
  type DiscordRpcSyncInput,
} from "@zerocode/contracts/discord-rpc";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { vi } from "vite-plus/test";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Persistence from "../platform/persistence.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createServerEnvironmentAtoms } from "./server.ts";

const environmentId = EnvironmentId.make("local");

vi.mock("./session.ts", () => ({
  createEnvironmentSessionAtoms: () => ({ sessionStateAtom: () => signedIn }),
}));
const signedIn = Atom.make(
  AsyncResult.success<AuthSessionState>({
    authenticated: true,
    auth: {
      policy: "loopback-browser",
      bootstrapMethods: [],
      sessionMethods: [],
      sessionCookieName: "test",
    },
    scopes: [AuthSettingsWriteScope],
    permissions: [AuthSettingsWriteScope],
  }),
);

describe("syncDiscordRpc", () => {
  it.effect("sends a switch-off that comes while the switch-on is still being answered", () =>
    Effect.gen(function* () {
      const received = yield* Queue.unbounded<boolean>();
      const release = yield* Deferred.make<void>();
      const client = {
        [WS_METHODS.serverSyncDiscordRpc]: ({ settings }: DiscordRpcSyncInput) =>
          Queue.offer(received, settings.enabled).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as(DEFAULT_DISCORD_RPC_STATUS),
          ),
      } as unknown as WsRpcProtocolClient;
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: new PrimaryConnectionTarget({
          environmentId,
          label: "Local",
          httpBaseUrl: "http://localhost:3000",
          wsBaseUrl: "ws://localhost:3000",
        }),
        state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
        session: yield* SubscriptionRef.make(Option.some({ client } as unknown as RpcSession)),
        prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      });
      const runtime = Atom.runtime(
        Layer.merge(
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
            run: (_environmentId, effect) =>
              Effect.provideService(
                effect,
                EnvironmentSupervisor.EnvironmentSupervisor,
                supervisor,
              ),
          } as EnvironmentRegistry.EnvironmentRegistry["Service"]),
          Layer.succeed(
            Persistence.EnvironmentCacheStore,
            {} as Persistence.EnvironmentCacheStore["Service"],
          ),
        ),
      );
      const atoms = createServerEnvironmentAtoms(runtime, {
        initialConfigValueAtom: () => Atom.make<ServerConfig | null>(null),
      });
      const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
        Effect.sync(() => registry.dispose()),
      );
      const sync = (enabled: boolean) =>
        Effect.forkChild(
          atoms.syncDiscordRpc.run(registry, {
            environmentId,
            input: {
              settings: { ...DEFAULT_DISCORD_RPC_SETTINGS, enabled },
              context: {} as DiscordRpcPresenceContext,
            },
          }),
          { startImmediately: true },
        );

      const on = yield* sync(true);
      expect(yield* Queue.take(received)).toBe(true);
      const off = yield* sync(false);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(on);
      yield* Fiber.join(off);

      expect(yield* Queue.clear(received)).toEqual([false]);
    }),
  );
});
