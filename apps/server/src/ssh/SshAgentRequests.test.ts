import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { SshAgentRequests, layer } from "./SshAgentRequests.ts";

const testLayer = layer.pipe(Layer.provide(NodeCrypto.layer));
const threadId = "chat";
const attach = {
  type: "attach",
  threadId,
  origin: "device",
  sessionId: "live",
  fingerprint: "SHA256:fixture",
} as const;
const next = Effect.fn("test.nextApproval")(function* () {
  const broker = yield* SshAgentRequests;
  return yield* broker.watch("alice", threadId).pipe(
    Stream.filter((items) => items.length > 0),
    Stream.map((items) => items[0]!),
    Stream.runHead,
    Effect.map((option) => {
      if (option._tag === "None") throw new Error("Missing proposal");
      return option.value;
    }),
  );
});

it.effect(
  "only the attached client can consume a command once, and execution shares no terminal output",
  () =>
    Effect.gen(function* () {
      const broker = yield* SshAgentRequests;
      const proposal = { action: "execute", command: "pwd" } as const;
      yield* Effect.flip(broker.ask(threadId, proposal));
      yield* broker.act("alice", attach);
      yield* Effect.flip(broker.act("bob", attach));
      const result = yield* broker.ask(threadId, proposal).pipe(Effect.forkScoped);
      const item = yield* next();
      expect(item).toMatchObject({
        sessionId: "live",
        origin: "device",
        command: "pwd",
        fingerprint: attach.fingerprint,
      });
      const claim = { type: "claim", threadId, id: item.id } as const;
      const complete = { ...claim, type: "complete", result: { message: "Sent" } } as const;
      yield* Effect.flip(broker.act("alice", complete));
      yield* Effect.flip(broker.act("bob", claim));
      yield* Effect.flip(broker.act("alice", { ...claim, threadId: "other" }));
      yield* broker.act("alice", claim);
      yield* Effect.flip(broker.act("alice", claim));
      yield* Effect.flip(broker.act("bob", complete));
      yield* broker.act("alice", complete);
      expect(yield* Fiber.join(result)).toEqual({ message: "Sent" });
      yield* Effect.flip(broker.act("alice", claim));
    }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "takeover, changed sessions, disconnects, decline and timeout invalidate approval IDs",
  () =>
    Effect.gen(function* () {
      const broker = yield* SshAgentRequests;
      for (const reason of ["detach", "new", "revoke", "decline", "timeout", "cancel"]) {
        yield* broker.act("alice", attach);
        const result = yield* broker
          .ask(threadId, { action: "interrupt" })
          .pipe(Effect.flip, Effect.forkScoped);
        const item = yield* next();
        const claim = { type: "claim", threadId, id: item.id } as const;
        if (reason === "detach")
          yield* broker.act("alice", { type: "detach", threadId, sessionId: "live" });
        if (reason === "new") yield* broker.act("alice", { ...attach, sessionId: "other" });
        if (reason === "revoke") yield* broker.revoke("alice");
        if (reason === "decline") yield* broker.act("alice", { ...claim, type: "decline" });
        if (reason === "timeout") yield* TestClock.adjust("4 minutes");
        if (reason === "cancel") yield* Fiber.interrupt(result);
        else expect((yield* Fiber.join(result))._tag).toBe("SshError");
        yield* Effect.flip(broker.act("alice", claim));
      }
    }).pipe(Effect.provide(testLayer)),
);

it.effect("only read approval can release bounded output and private keys are blocked", () =>
  Effect.gen(function* () {
    const broker = yield* SshAgentRequests;
    yield* broker.act("alice", attach);
    for (const action of ["read", "status", "disconnect"] as const) {
      const result = yield* broker.ask(threadId, { action }).pipe(Effect.result, Effect.forkScoped);
      const { id } = yield* next();
      yield* broker.act("alice", { type: "claim", threadId, id });
      const output =
        action === "disconnect" ? "-----BEGIN OPENSSH PRIVATE KEY-----" : "a".repeat(9000);
      yield* broker.act("alice", {
        type: "complete",
        threadId,
        id,
        result: { message: "Shared", output },
      });
      const value = yield* Fiber.join(result);
      if (action === "read") expect(value).toMatchObject({ success: { output: "a".repeat(4096) } });
      else expect(value._tag).toBe("Failure");
    }
  }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "profiles and one-off commands require explicit approval without attaching a session",
  () =>
    Effect.gen(function* () {
      const broker = yield* SshAgentRequests;
      yield* Effect.flip(broker.ask(threadId, { action: "profile" }));
      yield* broker.submitted(threadId, "alice");
      for (const proposal of [
        { action: "profile", host: "example.org" },
        { action: "execute", host: "example.org", command: "pwd", mode: "once" },
      ] as const) {
        const result = yield* broker.ask(threadId, proposal).pipe(Effect.forkScoped);
        const item = yield* next();
        expect(item.action).toBe(proposal.action === "profile" ? "profile" : "connect");
        expect(item.sessionId).toBeUndefined();
        yield* Effect.flip(broker.act("bob", { type: "claim", threadId, id: item.id }));
        yield* broker.act("alice", { type: "claim", threadId, id: item.id });
        yield* Effect.flip(broker.act("bob", { type: "claim", threadId, id: item.id }));
        yield* broker.act("alice", {
          type: "complete",
          threadId,
          id: item.id,
          result: { message: "Done" },
        });
        expect((yield* Fiber.join(result)).message).toBe("Done");
      }
      const request = yield* broker
        .ask(threadId, { action: "profile" })
        .pipe(Effect.flip, Effect.forkScoped);
      const item = yield* next();
      yield* broker.submitted(threadId, "bob");
      yield* Effect.flip(broker.act("alice", { type: "claim", threadId, id: item.id }));
      expect((yield* Fiber.join(request))._tag).toBe("SshError");
      yield* broker.revoke("bob");
      yield* Effect.flip(broker.ask(threadId, { action: "profile" }));
    }).pipe(Effect.provide(testLayer)),
);
