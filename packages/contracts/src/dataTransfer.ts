import * as Schema from "effect/Schema";

import { ProjectId } from "./baseSchemas.ts";

/** One upload request. Small enough to arrive on a slow line within Node's limit of five minutes. */
export const DATA_IMPORT_CHUNK_BYTES = 8 * 1024 * 1024;
/** How long the server waits for the next chunk before it ends an upload. */
export const DATA_IMPORT_IDLE_MINUTES = 10;

const Idle = Schema.Struct({ status: Schema.Literal("idle") });
const Failed = Schema.Struct({ status: Schema.Literal("failed"), reason: Schema.String });

export const DataExportState = Schema.Union([
  Idle,
  Schema.Struct({ status: Schema.Literal("running"), progress: Schema.Number }),
  Schema.Struct({
    status: Schema.Literal("ready"),
    fileName: Schema.String,
    sizeBytes: Schema.Number,
    /** Works without a session until the file is discarded, so treat it as a secret. */
    downloadPath: Schema.String,
  }),
  Failed,
]);
export type DataExportState = typeof DataExportState.Type;

export const DataImportProject = Schema.Struct({
  projectId: ProjectId,
  title: Schema.String,
  threadCount: Schema.Number,
  /** The project's folder on the computer the export came from. */
  sourceFolder: Schema.String,
  /** The most likely folder on this computer. */
  folder: Schema.String,
  folderFound: Schema.Boolean,
});
export type DataImportProject = typeof DataImportProject.Type;

export const DataImportReview = Schema.Struct({
  sourceLabel: Schema.String,
  exportedAt: Schema.String,
  threadCount: Schema.Number,
  projects: Schema.Array(DataImportProject),
});
export type DataImportReview = typeof DataImportReview.Type;

export const DataImportState = Schema.Union([
  Idle,
  Schema.Struct({
    status: Schema.Literal("uploading"),
    receivedBytes: Schema.Number,
    sizeBytes: Schema.Number,
  }),
  Schema.Struct({ status: Schema.Literal("preparing"), progress: Schema.Number }),
  Schema.Struct({ status: Schema.Literal("review"), ...DataImportReview.fields }),
  /** Confirmed, and too late to cancel. */
  Schema.Struct({ status: Schema.Literal("applying") }),
  Schema.Struct({ status: Schema.Literal("restarting") }),
  /** Nothing restarts a server that was started by hand; the data is swapped when it next starts. */
  Schema.Struct({ status: Schema.Literal("restart-needed") }),
  Failed,
]);
export type DataImportState = typeof DataImportState.Type;

export const DataTransferStatus = Schema.Struct({
  export: DataExportState,
  import: DataImportState,
  /** The data the last import replaced, kept so the import can be undone. */
  previous: Schema.NullOr(Schema.Struct({ replacedAt: Schema.String })),
});
export type DataTransferStatus = typeof DataTransferStatus.Type;

export const DataImportStartInput = Schema.Struct({
  sizeBytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
});
export type DataImportStartInput = typeof DataImportStartInput.Type;

export const DataImportStartResult = Schema.Struct({ uploadPath: Schema.String });
export type DataImportStartResult = typeof DataImportStartResult.Type;

/**
 * The answer to `POST <uploadPath>?offset=N` with the file from byte N on. `offset` is where the next
 * chunk starts, also when N was wrong (409), so a client that lost an answer carries on from there.
 */
export const DataImportChunkResult = Schema.Struct({ offset: Schema.Number });
export type DataImportChunkResult = typeof DataImportChunkResult.Type;

export const DataTransferAction = Schema.Union([
  Schema.Struct({ type: Schema.Literal("start-export") }),
  Schema.Struct({ type: Schema.Literal("discard-export") }),
  Schema.Struct({
    type: Schema.Literal("cancel-import"),
    /** Cancels only this upload, so giving up on one cannot end an import that followed it. */
    uploadPath: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("apply-import"),
    folders: Schema.Record(ProjectId, Schema.String),
  }),
  Schema.Struct({ type: Schema.Literal("restore-previous") }),
  Schema.Struct({ type: Schema.Literal("delete-previous") }),
]);
export type DataTransferAction = typeof DataTransferAction.Type;

export class DataTransferError extends Schema.TaggedError<DataTransferError>()(
  "DataTransferError",
  { reason: Schema.String },
) {
  override get message() {
    return this.reason;
  }
}
