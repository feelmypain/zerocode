import type { SshAction, SshEvent } from "@zerocode/contracts/ssh";
import * as PtyAdapter from "@zerocode/shared/PtyAdapter";
import { discoverSshDestinations } from "@zerocode/ssh/config";
import { createSshWorkspace, workspaceFailure } from "@zerocode/ssh/workspace";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as SshAgentRequests from "./SshAgentRequests.ts";

type Output = Extract<SshEvent, { type: "data" }>;

// Bound queued output per session for slow links. An offset gap tells the client to resync
// from scrollback. Keep prompts and session changes in order even when output is truncated.
export function bufferSshEvents(offer: (read: () => SshEvent) => void) {
  const pending = new Map<string, { value: Output }>();
  return (event: SshEvent) => {
    if (event.type !== "data") {
      pending.delete(event.type === "prompt" ? event.prompt.sessionId : event.session.id);
      offer(() => event);
      return;
    }
    const { sessionId } = event;
    const queued = pending.get(sessionId);
    if (queued) {
      queued.value = { ...event, data: (queued.value.data + event.data).slice(-65536) };
      return;
    }
    const batch = { value: event };
    pending.set(sessionId, batch);
    offer(() => {
      if (pending.get(sessionId) === batch) pending.delete(sessionId);
      return batch.value;
    });
  };
}

const make = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const pty = yield* PtyAdapter.PtyAdapter;
  const sessions = yield* SessionStore.SessionStore;
  const approvals = yield* SshAgentRequests.SshAgentRequests;
  const run = Effect.runPromiseWith(yield* Effect.context<FileSystem.FileSystem | Path.Path>());
  const workspace = createSshWorkspace({
    directory: path.join(stateDir, "ssh"),
    desktop: false,
    spawnPty: (input) => run(pty.spawn(input)),
    discover: () => run(discoverSshDestinations()),
  });
  yield* Effect.addFinalizer(() => Effect.sync(() => workspace.dispose()));
  yield* sessions.streamChanges.pipe(
    Stream.runForEach((change) =>
      Effect.gen(function* () {
        if (change.type === "clientRemoved") {
          yield* approvals.revoke(change.sessionId);
          workspace.closeOwner(change.sessionId);
        }
      }),
    ),
    Effect.forkScoped,
  );
  const request = Effect.fn("SshWorkspace.request")(function* (owner: string, action: SshAction) {
    return yield* Effect.tryPromise({
      try: () => workspace.request(owner, action),
      catch: workspaceFailure,
    });
  });
  const events = (owner: string) =>
    Stream.callback<() => SshEvent>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() =>
          workspace.subscribe(
            owner,
            bufferSshEvents((read) => Queue.offerUnsafe(queue, read)),
          ),
        ),
        (cancel) => Effect.sync(cancel),
      ),
    ).pipe(Stream.map((read) => read()));
  return { request, events };
});

export class SshWorkspace extends Context.Service<SshWorkspace, Effect.Success<typeof make>>()(
  "zerocode/ssh/SshWorkspace",
) {}
export const layer = Layer.effect(SshWorkspace, make);
