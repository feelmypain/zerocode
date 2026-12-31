import * as NodeModule from "node:module";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

const NTDLL = "zerocode-processes-ntdll";
const USER32 = "zerocode-processes-user32";

const SYSTEM_PROCESS_INFORMATION = 5;
const STATUS_INFO_LENGTH_MISMATCH = 0xc0000004;
const INITIAL_TABLE_BYTES = 1024 * 1024;
const MAX_TABLE_BYTES = 64 * 1024 * 1024;

// A single-executable server resolves packages on disk only through `require`.
const requireForFfi = NodeModule.createRequire(import.meta.url);

/** Lazily loads `ffi-rs` and opens the system libraries on first use; null if unavailable. */
const NativeBinding = Context.Reference<typeof import("ffi-rs") | null>(
  "zerocode/process/windowsProcesses/NativeBinding",
  {
    defaultValue: () => {
      try {
        const loaded = requireForFfi("ffi-rs") as typeof import("ffi-rs");
        loaded.open({ library: NTDLL, path: "ntdll.dll" });
        loaded.open({ library: USER32, path: "user32.dll" });
        return loaded;
      } catch {
        return null;
      }
    },
  },
);

export interface WindowsProcess {
  readonly pid: number;
  /** 0 once the parent has exited. */
  readonly ppid: number;
  readonly started: string;
}

/**
 * Reads the 64-bit `SYSTEM_PROCESS_INFORMATION` list. Windows never re-parents: a process keeps
 * naming an exited parent, whose pid may since belong to an unrelated process. So a parent counts
 * only while it is listed and is not younger than its child.
 */
export function parseWindowsProcessTable(table: Buffer): ReadonlyArray<WindowsProcess> {
  const rows: Array<{ pid: number; ppid: number; started: bigint }> = [];
  for (let offset = 0, next = -1; next !== 0; offset += next) {
    next = table.readUInt32LE(offset);
    const pid = Number(table.readBigUInt64LE(offset + 80));
    // The idle process names itself as its parent.
    if (pid === 0) continue;
    rows.push({
      pid,
      ppid: Number(table.readBigUInt64LE(offset + 88)),
      started: table.readBigInt64LE(offset + 32),
    });
  }
  const startedByPid = new Map(rows.map((row) => [row.pid, row.started]));
  return rows.map(({ pid, ppid, started }) => {
    const parentStarted = startedByPid.get(ppid);
    return {
      pid,
      ppid: parentStarted !== undefined && parentStarted <= started ? ppid : 0,
      started: String(started),
    };
  });
}

let tableBytes = INITIAL_TABLE_BYTES;

/** Every running process; empty if Windows would not list them. */
export const readWindowsProcessTable: Effect.Effect<ReadonlyArray<WindowsProcess>> = Effect.gen(
  function* () {
    const native = yield* NativeBinding;
    if (native === null) return [];
    const { DataType, load } = native;
    while (tableBytes <= MAX_TABLE_BYTES) {
      const table = Buffer.allocUnsafeSlow(tableBytes);
      const status = load({
        library: NTDLL,
        funcName: "NtQuerySystemInformation",
        retType: DataType.I32,
        paramsType: [DataType.I32, DataType.U8Array, DataType.U32, DataType.U8Array],
        paramsValue: [SYSTEM_PROCESS_INFORMATION, table, table.length, Buffer.alloc(4)],
        // The threaded ffi-rs call can crash under GC. Keep both output buffers live until it returns.
        runInNewThread: false,
      });
      if (status === 0) return parseWindowsProcessTable(table);
      if (status >>> 0 !== STATUS_INFO_LENGTH_MISMATCH) return [];
      tableBytes *= 2;
    }
    return [];
  },
).pipe(Effect.catchDefect(() => Effect.succeed([])));

/** The processes that show a window on this desktop. */
const readWindowOwners = Effect.gen(function* () {
  const native = yield* NativeBinding;
  const owners = new Set<number>();
  if (native === null) return owners;
  const { DataType, load } = native;
  const owner = Buffer.alloc(4);
  let window = 0;
  for (;;) {
    window = load({
      library: USER32,
      funcName: "FindWindowExW",
      retType: DataType.I64,
      paramsType: [DataType.I64, DataType.I64, DataType.I64, DataType.I64],
      paramsValue: [0, window, 0, 0],
    });
    if (window === 0) return owners;
    const visible = load({
      library: USER32,
      funcName: "IsWindowVisible",
      retType: DataType.I32,
      paramsType: [DataType.I64],
      paramsValue: [window],
    });
    if (visible === 0) continue;
    load({
      library: USER32,
      funcName: "GetWindowThreadProcessId",
      retType: DataType.U32,
      paramsType: [DataType.I64, DataType.U8Array],
      paramsValue: [window, owner],
    });
    owners.add(owner.readUInt32LE());
  }
});

/**
 * Leaves out every tree that shows a window. An agent also opens browsers, editors and the app it
 * builds for the user, and ending any part of such a tree can take its window along.
 */
export function withoutWindowTrees<Row extends Pick<WindowsProcess, "pid" | "ppid">>(
  rows: ReadonlyArray<Row>,
  windowOwners: ReadonlySet<number>,
): ReadonlyArray<Row> {
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const rootOf = (row: Row) => {
    // A reused pid can make two rows each other's parent, as rows may come from different reads.
    const seen = new Set<Row>();
    let root = row;
    for (let next: Row | undefined = row; next && !seen.has(next); next = byPid.get(next.ppid)) {
      seen.add(next);
      root = next;
    }
    return root;
  };
  const windowRoots = new Set(rows.filter((row) => windowOwners.has(row.pid)).map(rootOf));
  return rows.filter((row) => !windowRoots.has(rootOf(row)));
}

export const omitWindowTrees = <Row extends Pick<WindowsProcess, "pid" | "ppid">>(
  rows: ReadonlyArray<Row>,
) =>
  rows.length === 0
    ? Effect.succeed(rows)
    : readWindowOwners.pipe(Effect.map((owners) => withoutWindowTrees(rows, owners)));
