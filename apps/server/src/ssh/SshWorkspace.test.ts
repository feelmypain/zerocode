import type { SshEvent } from "@zerocode/contracts/ssh";
import { expect, it } from "vite-plus/test";
import { bufferSshEvents } from "./SshWorkspace.ts";

it("bounds slow terminal output without losing prompts, ordering or offsets", () => {
  const reads: (() => SshEvent)[] = [];
  const emit = bufferSshEvents((read) => reads.push(read));
  const send = (sessionId: string, data: string, offset: number) =>
    emit({ type: "data", sessionId, data, offset });
  send("1", "a".repeat(64000), 64000);
  send("2", "test", 4);
  send("1", "b".repeat(4000), 68000);
  const prompt = {
    type: "prompt",
    prompt: { sessionId: "1", id: "answer", kind: "password", message: "Password" },
  } as const;
  emit(prompt);
  send("1", "ok", 68002);
  const events = reads.map((read) => read());
  expect(events).toHaveLength(4);
  expect(events[0]).toMatchObject({
    sessionId: "1",
    data: "a".repeat(61536) + "b".repeat(4000),
    offset: 68000,
  });
  expect(events[1]).toMatchObject({ sessionId: "2", data: "test", offset: 4 });
  expect(events[2]).toEqual(prompt);
  expect(events[3]).toMatchObject({ sessionId: "1", data: "ok", offset: 68002 });
  send("1", "!", 68003);
  expect(reads[4]?.()).toMatchObject({ data: "!", offset: 68003 });
});
