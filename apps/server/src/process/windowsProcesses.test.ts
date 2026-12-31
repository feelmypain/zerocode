import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@zerocode/shared/HostProcess";
import * as Effect from "effect/Effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  parseWindowsProcessTable,
  readWindowsProcessTable,
  withoutWindowTrees,
} from "./windowsProcesses.ts";

const processTable = (
  rows: ReadonlyArray<{ readonly pid: number; readonly ppid: number; readonly started: number }>,
) =>
  Buffer.concat(
    rows.map(({ pid, ppid, started }, index) => {
      // Each entry is followed by its threads, so entries differ in length.
      const entry = Buffer.alloc(256 + index * 80);
      entry.writeUInt32LE(index === rows.length - 1 ? 0 : entry.length, 0);
      entry.writeBigInt64LE(BigInt(started), 32);
      entry.writeBigUInt64LE(BigInt(pid), 80);
      entry.writeBigUInt64LE(BigInt(ppid), 88);
      return entry;
    }),
  );

describe("windowsProcesses", () => {
  it("names a parent only while it runs, never a process that took its pid", () => {
    const rows = parseWindowsProcessTable(
      processTable([
        { pid: 0, ppid: 0, started: 0 },
        { pid: 100, ppid: 4, started: 10 },
        { pid: 200, ppid: 100, started: 20 },
        // Its parent 300 exited, and a later process got that pid.
        { pid: 400, ppid: 300, started: 30 },
        { pid: 300, ppid: 100, started: 40 },
      ]),
    );
    assert.deepStrictEqual(rows, [
      { pid: 100, ppid: 0, started: "10" },
      { pid: 200, ppid: 100, started: "20" },
      { pid: 400, ppid: 0, started: "30" },
      { pid: 300, ppid: 100, started: "40" },
    ]);
  });

  it("leaves out every tree that shows a window, from its first process to its last", () => {
    const rows = [
      // `npm run dev` of a desktop app: npm > app > its helper.
      { pid: 10, ppid: 0 },
      { pid: 11, ppid: 10 },
      { pid: 12, ppid: 11 },
      // A web server.
      { pid: 20, ppid: 0 },
      { pid: 21, ppid: 20 },
      // Reused pids can name each other.
      { pid: 30, ppid: 31 },
      { pid: 31, ppid: 30 },
    ];
    assert.deepStrictEqual(
      withoutWindowTrees(rows, new Set([11, 999])).map((row) => row.pid),
      [20, 21, 30, 31],
    );
  });

  it.effect.skipIf(HostProcess.Platform.defaultValue() !== "win32")(
    "lists this process under the one that started it",
    () =>
      Effect.gen(function* () {
        const rows = yield* readWindowsProcessTable;
        assert.strictEqual(rows.find((row) => row.pid === process.pid)?.ppid, process.ppid);
      }),
  );

  // A native access violation would take down the test worker. Isolate the repeated reads.
  it.live.skipIf(HostProcess.Platform.defaultValue() !== "win32")(
    "survives repeated Windows process reads under garbage collection",
    () =>
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const command = ChildProcess.make(
          process.execPath,
          [
            "--expose-gc",
            "--input-type=module",
            "--eval",
            `
            import * as Effect from "effect/Effect";
            import { readWindowsProcessTable } from "./windowsProcesses.ts";
            for (let read = 0; read < 100; read++) {
              const reading = Effect.runPromise(readWindowsProcessTable);
              gc();
              const self = (await reading).find(row => row.pid === process.pid);
              if (self?.ppid !== process.ppid) throw new Error("wrong process tree");
            }
          `,
          ],
          { cwd: import.meta.dirname, stderr: "inherit", windowsHide: true },
        );
        assert.strictEqual(Number(yield* spawner.exitCode(command)), 0);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
