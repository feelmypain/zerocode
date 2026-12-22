import {
  DATA_IMPORT_IDLE_MINUTES,
  type DataImportStartInput,
  type DataImportStartResult,
  type DataTransferAction,
  DataTransferError,
  type DataTransferStatus,
  type ProjectId,
} from "@zerocode/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Fiber from "effect/Fiber";
import * as FiberHandle from "effect/FiberHandle";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { base64UrlEncode, timingSafeEqualBase64Url } from "../auth/utils.ts";
import * as ServerConfig from "../config.ts";
import * as ServerRestart from "../serverRestart.ts";
import { applyImport, checkFolders } from "./applyImport.ts";
import { exportData, exportFileName } from "./exportData.ts";
import { transferPaths } from "./exportFormat.ts";
import { readExportHeader, type StagedImport, stageImport } from "./stageImport.ts";
import { deleteReplacedData, planSwap, readReplacedData, type SwapKind } from "./swapData.ts";
import { type ReportProgress, requireFreeSpace, toDataTransferError } from "./transferFiles.ts";

export const DATA_EXPORT_ROUTE_PREFIX = "/api/data-transfer/export";
export const DATA_IMPORT_ROUTE_PREFIX = "/api/data-transfer/import";

const EXPORT_LIFETIME = Duration.days(1);
const UPLOAD_TIMEOUT = Duration.minutes(DATA_IMPORT_IDLE_MINUTES);
const PROGRESS_INTERVAL = Duration.millis(500);

const uploadPathOf = (token: string) => `${DATA_IMPORT_ROUTE_PREFIX}/${token}`;

export interface ReceivedChunk {
  readonly accepted: boolean;
  /** Where the next chunk starts. */
  readonly offset: number;
}

export class DataTransfer extends Context.Service<
  DataTransfer,
  {
    readonly status: Stream.Stream<DataTransferStatus>;
    readonly startImport: (
      input: DataImportStartInput,
    ) => Effect.Effect<DataImportStartResult, DataTransferError>;
    readonly runAction: (action: DataTransferAction) => Effect.Effect<void, DataTransferError>;
    /** The finished export behind a download link, or null. */
    readonly findExport: (
      token: string,
    ) => Effect.Effect<{ readonly path: string; readonly fileName: string } | null>;
    /** Null when the link's upload is over. An upload that cannot succeed fails and ends here. */
    readonly receiveChunk: <E>(
      token: string,
      offset: number,
      body: Stream.Stream<Uint8Array, E>,
    ) => Effect.Effect<ReceivedChunk | null, DataTransferError>;
  }
>()("zerocode/dataTransfer/DataTransfer") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const restart = yield* ServerRestart.ServerRestart;
  const context = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | ServerConfig.ServerConfig
  >();
  const paths = transferPaths(path, config.stateDir);

  const lastFailure = yield* fs.readFileString(paths.failure).pipe(Effect.option);
  const status = yield* SubscriptionRef.make<DataTransferStatus>({
    export: { status: "idle" },
    import: Option.match(lastFailure, {
      onNone: () => ({ status: "idle" }),
      onSome: (reason) => ({ status: "failed", reason }),
    }),
    previous: yield* readReplacedData,
  });
  const publish = (change: Partial<DataTransferStatus>) =>
    SubscriptionRef.updateSome(status, (current) => {
      const next = { ...current, ...change };
      return Equal.equals(current, next) ? Option.none() : Option.some(next);
    });
  const importStatus = Effect.map(SubscriptionRef.get(status), (current) => current.import.status);

  // Jobs belong to the server, so a client can disconnect and see them again later.
  const exportJob = yield* FiberHandle.make();
  const importJob = yield* FiberHandle.make<void, DataTransferError>();
  const chunkJob = yield* FiberHandle.make<ReceivedChunk, DataTransferError>();
  const oneAction = yield* Semaphore.make(1);
  let finishedExport: { token: string; path: string; fileName: string } | null = null;
  /** Kept until its import ends, so it also tells one import from the next. */
  let upload: { token: string; sizeBytes: number; receivedBytes: number } | null = null;
  let staged: StagedImport | null = null;

  const newToken = random.randomBytes(32).pipe(Effect.map(base64UrlEncode), Effect.orDie);

  /** Jobs report from inside streams and statements; clients hear of it at a steady pace. */
  const withProgress = Effect.fnUntraced(function* <A, E, R>(
    show: (progress: number) => Effect.Effect<void>,
    job: (onProgress: ReportProgress) => Effect.Effect<A, E, R>,
  ) {
    let progress = 0;
    yield* Effect.suspend(() => show(Math.floor(progress * 100) / 100)).pipe(
      Effect.repeat(Schedule.spaced(PROGRESS_INTERVAL)),
      Effect.forkScoped,
    );
    return yield* job((next) => {
      progress = next;
    });
  }, Effect.scoped);

  /** Turns a job's failure into its last status. A cancelled job leaves that to who cancelled it. */
  const endWith = (action: string, end: (error: DataTransferError) => Effect.Effect<void>) =>
    Effect.catchCause((cause: Cause.Cause<unknown>) => {
      if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
      const error = toDataTransferError(action)(Cause.squash(cause));
      return Effect.logWarning(action, { cause }).pipe(
        Effect.andThen(end(error)),
        Effect.andThen(Effect.fail(error)),
      );
    });

  const removeExport = fs.remove(paths.exports, { recursive: true, force: true });
  const runExport = Effect.gen(function* () {
    const fileName = yield* exportFileName;
    const file = path.join(paths.exports, fileName);
    yield* Effect.acquireRelease(
      removeExport.pipe(Effect.andThen(fs.makeDirectory(paths.exports, { recursive: true }))),
      () => removeExport.pipe(Effect.ignore({ log: true })),
    );
    yield* withProgress(
      (progress) => publish({ export: { status: "running", progress } }),
      (onProgress) => exportData(file, onProgress),
    );
    const token = yield* newToken;
    finishedExport = { token, path: file, fileName };
    yield* publish({
      export: {
        status: "ready",
        fileName,
        sizeBytes: Number((yield* fs.stat(file)).size),
        downloadPath: `${DATA_EXPORT_ROUTE_PREFIX}/${token}`,
      },
    });
    // Everything in it is readable by whoever finds the file, so it does not stay around.
    yield* Effect.sleep(EXPORT_LIFETIME);
    finishedExport = null;
    yield* publish({ export: { status: "idle" } });
  }).pipe(
    Effect.scoped,
    endWith("The export failed.", ({ reason }) =>
      publish({ export: { status: "failed", reason } }),
    ),
  );

  const discardExport = Effect.gen(function* () {
    yield* FiberHandle.clear(exportJob);
    finishedExport = null;
    yield* publish({ export: { status: "idle" } });
  });

  const findExport = (token: string) =>
    Effect.sync(() =>
      finishedExport !== null && timingSafeEqualBase64Url(token, finishedExport.token)
        ? finishedExport
        : null,
    );

  const startExport = Effect.gen(function* () {
    if ((yield* SubscriptionRef.get(status)).export.status === "running") return;
    yield* discardExport;
    yield* publish({ export: { status: "running", progress: 0 } });
    yield* FiberHandle.run(exportJob, runExport);
  });

  const discardImport = Effect.gen(function* () {
    upload = null;
    staged = null;
    yield* fs.remove(paths.upload, { force: true });
    yield* fs.remove(paths.incoming, { recursive: true, force: true });
  });
  const endImport = endWith("The import failed.", ({ reason }) =>
    discardImport.pipe(
      Effect.ignore({ log: true }),
      Effect.andThen(publish({ import: { status: "failed", reason } })),
    ),
  );

  const awaitChunk = FiberHandle.run(
    importJob,
    Effect.sleep(UPLOAD_TIMEOUT).pipe(
      Effect.andThen(
        Effect.fail(
          new DataTransferError({ reason: "The upload stopped. Start the import again." }),
        ),
      ),
      endImport,
    ),
  );

  const stageUpload = Effect.gen(function* () {
    const next = yield* withProgress(
      (progress) => publish({ import: { status: "preparing", progress } }),
      (onProgress) => stageImport(paths.upload, onProgress),
    );
    yield* fs.remove(paths.upload, { force: true });
    staged = next;
    yield* publish({ import: { status: "review", ...next.review } });
  }).pipe(endImport);

  const requireNoImport = Effect.gen(function* () {
    const current = yield* importStatus;
    if (current !== "idle" && current !== "failed") {
      return yield* new DataTransferError({
        reason: "Another import is still open. Finish or cancel it first.",
      });
    }
    // Its last step failed, and the next start repeats it. A new plan would replace that one.
    if (yield* fs.exists(paths.plan)) {
      return yield* new DataTransferError({
        reason: "ZeroCode still has to finish the last import. Restart it, then try again.",
      });
    }
  });

  const startImport = Effect.fn("DataTransfer.startImport")(
    function* ({ sizeBytes }: DataImportStartInput) {
      yield* requireNoImport;
      yield* fs.makeDirectory(paths.root, { recursive: true });
      yield* requireFreeSpace(paths.root, sizeBytes, "Importing");
      yield* fs.remove(paths.failure, { force: true });
      yield* fs.writeFile(paths.upload, new Uint8Array(), { mode: 0o600 });
      const token = yield* newToken;
      upload = { token, sizeBytes, receivedBytes: 0 };
      yield* publish({ import: { status: "uploading", receivedBytes: 0, sizeBytes } });
      yield* awaitChunk;
      return { uploadPath: uploadPathOf(token) };
    },
    Effect.mapError(toDataTransferError("The import could not start.")),
    oneAction.withPermits(1),
    Effect.provide(context),
  );

  const receiveChunk = Effect.fn("DataTransfer.receiveChunk")(function* <E>(
    token: string,
    offset: number,
    body: Stream.Stream<Uint8Array, E>,
  ) {
    const current = upload;
    if (current === null || !timingSafeEqualBase64Url(token, current.token)) return null;
    // After a dropped connection the client sends a chunk again while its first request can hang.
    yield* FiberHandle.clear(chunkJob);
    const refused = () => ({ accepted: false, offset: current.receivedBytes });
    if (offset !== current.receivedBytes || offset === current.sizeBytes) return refused();
    const receive = Effect.gen(function* () {
      yield* FiberHandle.clear(importJob);
      const file = yield* fs.open(paths.upload, { flag: "r+" });
      yield* file.seek(BigInt(offset), "start");
      let end = offset;
      let disconnected = false;
      yield* body.pipe(
        // The client went away: it can send this chunk again.
        Stream.catch(() => {
          disconnected = true;
          return Stream.empty;
        }),
        Stream.runForEach(
          Effect.fnUntraced(function* (chunk) {
            end += chunk.byteLength;
            if (end > current.sizeBytes) {
              return yield* new DataTransferError({
                reason: "The file changed during the upload.",
              });
            }
            yield* file.writeAll(chunk);
          }),
        ),
      );
      if (disconnected) {
        yield* awaitChunk;
        return refused();
      }
      if (offset === 0) {
        const { databaseBytes } = yield* readExportHeader(paths.upload);
        yield* requireFreeSpace(paths.root, current.sizeBytes - end + databaseBytes, "Importing");
      }
      current.receivedBytes = end;
      yield* publish({
        import: { status: "uploading", receivedBytes: end, sizeBytes: current.sizeBytes },
      });
      yield* end === current.sizeBytes ? FiberHandle.run(importJob, stageUpload) : awaitChunk;
      return { accepted: true, offset: end };
    }).pipe(Effect.scoped, endImport, Effect.provide(context));
    return yield* Fiber.join(yield* FiberHandle.run(chunkJob, receive));
  });

  /** Everything is ready on disk; the next start swaps it in before it opens the database. */
  const requestSwap = (kind: SwapKind) =>
    planSwap(kind).pipe(
      Effect.andThen(
        publish({ import: { status: restart === null ? "restart-needed" : "restarting" } }),
      ),
      // Reply before stopping: the restart closes this connection.
      Effect.andThen(
        restart === null
          ? Effect.void
          : restart.pipe(Effect.delay("500 millis"), Effect.forkDetach, Effect.asVoid),
      ),
      Effect.uninterruptible,
    );

  const applyStaged = Effect.fn("DataTransfer.applyStaged")(function* (
    folders: Readonly<Record<ProjectId, string>>,
  ) {
    const current = staged;
    if (current === null || (yield* importStatus) !== "review") {
      return yield* new DataTransferError({
        reason: "This import is no longer open. Start it again.",
      });
    }
    const moves = yield* checkFolders(current.review.projects, folders);
    const applying = yield* FiberHandle.run(
      importJob,
      publish({ import: { status: "applying" } }).pipe(
        Effect.andThen(applyImport(current, moves)),
        Effect.andThen(requestSwap("import")),
        endImport,
        Effect.provide(context),
      ),
    );
    yield* Fiber.join(applying);
  });

  const cancelImport = Effect.fn("DataTransfer.cancelImport")(function* (
    uploadPath: string | undefined,
  ) {
    if (
      uploadPath !== undefined &&
      (upload === null || uploadPath !== uploadPathOf(upload.token))
    ) {
      return;
    }
    const current = yield* importStatus;
    if (current === "applying" || current === "restarting") {
      return yield* new DataTransferError({
        reason: `ZeroCode is already ${current === "applying" ? "applying this import" : "restarting"}.`,
      });
    }
    yield* FiberHandle.clear(chunkJob);
    yield* FiberHandle.clear(importJob);
    if (current === "restart-needed") yield* fs.remove(paths.plan, { force: true });
    yield* discardImport;
    yield* fs.remove(paths.failure, { force: true });
    yield* publish({ import: { status: "idle" } });
  });

  const requirePrevious = Effect.gen(function* () {
    if ((yield* SubscriptionRef.get(status)).previous !== null) return;
    return yield* new DataTransferError({ reason: "The earlier data is no longer here." });
  });

  const runAction = Effect.fn("DataTransfer.runAction")(
    function* (action: DataTransferAction) {
      switch (action.type) {
        case "start-export":
          return yield* startExport;
        case "discard-export":
          return yield* discardExport;
        case "apply-import":
          return yield* applyStaged(action.folders);
        case "cancel-import":
          return yield* cancelImport(action.uploadPath);
        case "restore-previous":
          yield* requireNoImport;
          yield* requirePrevious;
          return yield* requestSwap("restore");
        case "delete-previous":
          yield* requireNoImport;
          yield* requirePrevious;
          yield* deleteReplacedData;
          return yield* publish({ previous: null });
      }
    },
    Effect.mapError(toDataTransferError("That did not work.")),
    oneAction.withPermits(1),
    Effect.provide(context),
  );

  return DataTransfer.of({
    status: SubscriptionRef.changes(status),
    startImport,
    runAction,
    findExport,
    receiveChunk,
  });
});

export const layer = Layer.effect(DataTransfer, make);
