// @effect-diagnostics nodeBuiltinImport:off -- Effect has no zstd stream, and a counted copy needs Node's.
import * as NodeFS from "node:fs";
import * as NodeStream from "node:stream";
import * as NodeStreamPromises from "node:stream/promises";

import { DataTransferError } from "@zerocode/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DatabaseMaintenance from "../persistence/DatabaseMaintenance.ts";

/** From 0 to 1. */
export type ReportProgress = (progress: number) => void;

const isDataTransferError = Schema.is(DataTransferError);

/** Keeps a reason already written for people; anything else follows `action`. */
export const toDataTransferError = (action: string) => (cause: unknown) =>
  isDataTransferError(cause)
    ? cause
    : new DataTransferError({
        reason: `${action} ${cause instanceof Error ? cause.message : String(cause)}`,
      });

export const requireFreeSpace = Effect.fn("DataTransfer.requireFreeSpace")(function* (
  directory: string,
  neededBytes: number,
  subject: string,
) {
  const freeBytes = yield* DatabaseMaintenance.freeBytes(directory);
  if (freeBytes >= neededBytes) return;
  return yield* new DataTransferError({
    reason: `${subject} needs ${DatabaseMaintenance.formatGiB(neededBytes)} of free disk space on this computer. ${DatabaseMaintenance.formatGiB(freeBytes)} is free.`,
  });
});

/** A stage for `streamFile` that reports the bytes so far; throwing from `onBytes` ends the copy. */
export const countBytes = (onBytes: (total: number) => void) => {
  let total = 0;
  return new NodeStream.Transform({
    transform(chunk: Buffer, _encoding, done) {
      total += chunk.length;
      try {
        onBytes(total);
        done(null, chunk);
      } catch (cause) {
        done(cause as Error);
      }
    },
  });
};

export const streamFile = (input: {
  readonly from: string;
  readonly stages: ReadonlyArray<NodeJS.ReadWriteStream>;
  readonly to: string;
  readonly failure: string;
}) =>
  Effect.tryPromise({
    try: (signal) =>
      NodeStreamPromises.pipeline(
        [
          NodeFS.createReadStream(input.from, { highWaterMark: 1024 * 1024 }),
          ...input.stages,
          NodeFS.createWriteStream(input.to, { mode: 0o600 }),
        ],
        { signal },
      ),
    catch: toDataTransferError(input.failure),
  });
