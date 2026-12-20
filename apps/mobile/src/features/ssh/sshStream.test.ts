import type { SshClient } from "@zerocode/client-runtime/ssh";
import { terminalOutputText } from "@zerocode/client-runtime/state/terminal";
import type { SshEvent, SshReply, SshSession } from "@zerocode/contracts/ssh";
import { expect, it, vi } from "vite-plus/test";
import { observeSession, type SshView } from "./sshStream";

const session: SshSession = {
  id: "terminal",
  status: "connected",
  host: {
    id: "host",
    label: "Example",
    hostname: "server.example",
    port: 22,
    username: "alice",
    auth: "password",
    policy: "auto",
  },
};
function stream() {
  const listeners = new Set<(event: SshEvent) => void>();
  const emit = (event: SshEvent) => {
    for (const listener of listeners) listener(event);
  };
  const first = Promise.withResolvers<SshReply>();
  const second = Promise.withResolvers<SshReply>();
  const request = vi
    .fn<SshClient["request"]>()
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise);
  const views: SshView[] = [];
  const unsubscribe = observeSession(
    {
      request,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    session.id,
    (view) => views.push(view),
    (error) => {
      throw error;
    },
  );
  return { views, emit, first, second, request, unsubscribe };
}
it("joins snapshots and overlapping live events without duplicated output", async () => {
  const { views, emit, first, unsubscribe } = stream();
  const prompt = {
    id: "prompt",
    kind: "challenge" as const,
    sessionId: session.id,
    message: "Code",
  };
  emit({ type: "prompt", prompt });
  emit({ type: "data", sessionId: session.id, data: "cdef", offset: 6 });
  first.resolve({ session, history: "abcd", historyOffset: 4 });
  await first.promise;
  emit({ type: "data", sessionId: "other", data: "ignored" });
  emit({ type: "data", sessionId: session.id, data: "def", offset: 6 });
  expect(views.at(-1)?.prompt).toEqual(prompt);
  expect(terminalOutputText(views.at(-1)!.buffer.output)).toBe("abcdef");
  unsubscribe();
  emit({ type: "data", sessionId: session.id, data: "stale", offset: 11 });
  expect(terminalOutputText(views.at(-1)!.buffer.output)).toBe("abcdef");
});
it("resyncs a gap and never replays input", async () => {
  const { first, second, views, emit, request, unsubscribe } = stream();
  first.resolve({ session, history: "abc", historyOffset: 3 });
  await first.promise;
  emit({ type: "data", sessionId: session.id, data: "z", offset: 9 });
  second.resolve({ session, history: "abcdefghz", historyOffset: 9 });
  await second.promise;
  expect(terminalOutputText(views.at(-1)!.buffer.output)).toBe("abcdefghz");
  expect(request.mock.calls.map(([action]) => action.type)).toEqual(["history", "history"]);
  unsubscribe();
});
