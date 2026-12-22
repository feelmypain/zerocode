import {
  DATA_IMPORT_CHUNK_BYTES,
  DATA_IMPORT_IDLE_MINUTES,
  DataImportChunkResult,
  type DataImportStartInput,
  type DataImportStartResult,
  type DataTransferAction,
  DataTransferError,
  type DataTransferStatus,
  type EnvironmentId,
} from "@zerocode/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";
import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import type { PreparedConnection } from "../connection/model.ts";
import { errorDisplayMessage, MarkedText, translatableMessage } from "../errors/translatable.ts";
import { resolveAssetUrl } from "./assets.ts";
import { type AtomCommand, squashAtomCommandFailure } from "./runtime.ts";

const CHUNK_TIMEOUT = "5 minutes";
const MIN_CHUNK_BYTES = 256 * 1024;
const FIRST_RETRY_DELAYS_SECONDS = [1, 2, 4, 8, 15];
const RETRY_DELAY_SECONDS = 30;
// A minute more than the server waits, so nothing is left there to cancel or to carry on with.
const GIVE_UP_AFTER_MILLIS = (DATA_IMPORT_IDLE_MINUTES + 1) * 60_000;
const CANCEL_RETRY_SECONDS = 5;

const decodeChunkResult = Schema.decodeUnknownSync(DataImportChunkResult);
const isDataTransferError = Schema.is(DataTransferError);

export class DataImportUploadError extends Schema.TaggedError<DataImportUploadError>()(
  "DataImportUploadError",
  {
    /** Whether the server still waits for the rest of the file. */
    serverWaits: Schema.Boolean,
    message: Schema.String,
    i18nMessage: MarkedText,
  },
) {}

const uploadError = (serverWaits: boolean, text: string) =>
  new DataImportUploadError({ serverWaits, ...translatableMessage(text) });

export interface DataImportFile<Body> {
  readonly sizeBytes: number;
  readonly readChunk: (start: number, end: number) => Promise<Body>;
}

type PostChunk<Body> = (
  url: string,
  body: Body,
  signal: AbortSignal,
) => Promise<{ readonly status: number; readonly json: () => Promise<unknown> }>;

interface DataImportUpload<Body> extends DataImportFile<Body> {
  readonly uploadPath: string;
  /** Asked before every chunk, since a reconnect can move to another address; null while offline. */
  readonly resolveUrl: (path: string) => string | null;
  readonly post: PostChunk<Body>;
}

interface ChunkAnswer {
  readonly status: number;
  /** Where the next chunk starts, when the server answered that. */
  readonly offset?: number;
}
const NO_ANSWER: ChunkAnswer = { status: 0 };

// No answer in time, or what proxies and tunnels say when they are busy or cannot reach the server.
const isLostConnection = (status: number) =>
  status === 0 ||
  status === 408 ||
  status === 429 ||
  (status >= 502 && status <= 504) ||
  status >= 520;

const sendChunk = <Body>(post: PostChunk<Body>, url: string, body: Body) =>
  Effect.tryPromise({
    try: async (signal): Promise<ChunkAnswer> => {
      const response = await post(url, body, signal);
      return response.status === 200 || response.status === 409
        ? { status: response.status, ...decodeChunkResult(await response.json()) }
        : { status: response.status };
    },
    catch: () => NO_ANSWER,
  }).pipe(
    Effect.timeout(CHUNK_TIMEOUT),
    Effect.orElseSucceed(() => NO_ANSWER),
  );

/**
 * Sends an export file in chunks and carries on after lost connections. "sent" means that the
 * server has the whole file, and "refused" that its status says why it does not want it. "gone"
 * means that it no longer waits for this file.
 */
export const sendDataImport = Effect.fn("sendDataImport")(function* <Body>({
  uploadPath,
  sizeBytes,
  readChunk,
  resolveUrl,
  post,
}: DataImportUpload<Body>) {
  let chunkBytes = DATA_IMPORT_CHUNK_BYTES;
  let offset = 0;
  let retries = 0;
  let arrivedAt = yield* Clock.currentTimeMillis;
  while (offset < sizeBytes) {
    const start = offset;
    const body = yield* Effect.tryPromise({
      try: () => readChunk(start, Math.min(start + chunkBytes, sizeBytes)),
      catch: () =>
        uploadError(
          true,
          msg("The file could not be read. Check that it is still there and choose it again."),
        ),
    });
    const url = resolveUrl(`${uploadPath}?offset=${start}`);
    const answer = url === null ? NO_ANSWER : yield* sendChunk(post, url, body);
    offset = answer.offset ?? start;
    if (offset > start) {
      retries = 0;
      arrivedAt = yield* Clock.currentTimeMillis;
      continue;
    }
    if (answer.status === 422) return "refused";
    if (answer.status === 404) return "gone";
    // A proxy on the way can take less at once than ZeroCode does.
    if (answer.status === 413 && chunkBytes > MIN_CHUNK_BYTES) {
      chunkBytes /= 2;
      continue;
    }
    if (answer.offset === undefined && !isLostConnection(answer.status)) {
      return yield* uploadError(
        true,
        msg(
          "The upload was refused with HTTP status {status}. If you connect through a proxy, check its upload limit.",
          { status: answer.status },
        ),
      );
    }
    if ((yield* Clock.currentTimeMillis) - arrivedAt >= GIVE_UP_AFTER_MILLIS) {
      return yield* uploadError(
        false,
        msg("The connection was lost. Choose the file again to start over."),
      );
    }
    yield* Effect.sleep(`${FIRST_RETRY_DELAYS_SECONDS[retries] ?? RETRY_DELAY_SECONDS} seconds`);
    retries += 1;
  }
  return "sent";
});

/** What this app does with an export file. Another client's upload only shows in the status. */
export type DataImportUploadPhase = "sending" | "cancelling";

interface UploadEnd {
  readonly cancelled: boolean;
  /** Why the file was not sent or, once cancelled, why it could not be. */
  readonly failure: string | null;
}

interface DataTransferTarget<Input> {
  readonly environmentId: EnvironmentId;
  readonly input: Input;
}

/** Exports and imports as an app runs them. Each action resolves with why it failed, or null. */
export function createDataTransferClient<Body, E>({
  registry,
  server,
  connectionAtom,
  post,
  holdApp,
  resolve,
}: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly server: {
    readonly dataTransfer: (
      target: DataTransferTarget<Record<string, never>>,
    ) => Atom.Atom<AsyncResult.AsyncResult<DataTransferStatus, unknown>>;
    readonly startDataImport: AtomCommand<
      DataTransferTarget<DataImportStartInput>,
      DataImportStartResult,
      E
    >;
    readonly runDataTransferAction: AtomCommand<DataTransferTarget<DataTransferAction>, void, E>;
  };
  readonly connectionAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<Option.Option<Pick<PreparedConnection, "httpBaseUrl">>>;
  readonly post: PostChunk<Body>;
  /** Keeps the app open and awake while it sends a file, until the result is called. */
  readonly holdApp: () => () => void;
  readonly resolve: MFunctionType;
}) {
  const uploads = new Map<
    EnvironmentId,
    { readonly cancel: Deferred.Deferred<void>; readonly ended: Promise<UploadEnd> }
  >();
  const uploadAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make<DataImportUploadPhase | null>(null).pipe(
      Atom.keepAlive,
      Atom.withLabel(`data-import-upload:${environmentId}`),
    ),
  );

  const statusAtom = (environmentId: EnvironmentId) =>
    server.dataTransfer({ environmentId, input: {} });
  const importStatus = (environmentId: EnvironmentId) =>
    AsyncResult.getOrElse(registry.get(statusAtom(environmentId)), () => null)?.import.status;

  const describe = (cause: Cause.Cause<unknown>) =>
    Cause.hasInterruptsOnly(cause)
      ? null
      : (errorDisplayMessage(squashAtomCommandFailure({ cause }), resolve) ??
        resolve(msg("An error occurred.")));

  const runAction = (environmentId: EnvironmentId, action: DataTransferAction) =>
    Effect.runPromise(
      Effect.matchCause(
        server.runDataTransferAction.run(registry, { environmentId, input: action }),
        { onFailure: describe, onSuccess: () => null },
      ),
    );

  /** Restarts the server with other data. */
  const switchData = async (
    environmentId: EnvironmentId,
    action: Extract<DataTransferAction, { type: "apply-import" | "restore-previous" }>,
  ) => {
    const unmount = registry.mount(statusAtom(environmentId));
    const failure = await runAction(environmentId, action);
    const status = importStatus(environmentId);
    unmount();
    // The connection can close before the answer arrives, and the server goes on.
    return status === "applying" || status === "restarting" || status === "restart-needed"
      ? null
      : failure;
  };

  /** Without this the server waits for the rest of the file, and refuses another import. */
  const cancelUpload = Effect.fn("DataTransfer.cancelUpload")(function* (
    environmentId: EnvironmentId,
    uploadPath: string,
  ) {
    const startedAt = yield* Clock.currentTimeMillis;
    // Out of reach, it ends the upload by itself after a while.
    while ((yield* Clock.currentTimeMillis) - startedAt < GIVE_UP_AFTER_MILLIS) {
      const result = yield* Effect.result(
        server.runDataTransferAction.run(registry, {
          environmentId,
          input: { type: "cancel-import", uploadPath },
        }),
      );
      if (Result.isSuccess(result)) return null;
      if (isDataTransferError(result.failure)) return result.failure.message;
      yield* Effect.sleep(`${CANCEL_RETRY_SECONDS} seconds`);
    }
    return null;
  });

  const sendFile = (environmentId: EnvironmentId, uploadPath: string, file: DataImportFile<Body>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => [
        holdApp(),
        // Nothing else may be watching these once the settings page is closed.
        registry.mount(connectionAtom(environmentId)),
        registry.mount(statusAtom(environmentId)),
      ]),
      () =>
        sendDataImport({
          ...file,
          uploadPath,
          post,
          resolveUrl: (path) => {
            const connection = Option.getOrNull(registry.get(connectionAtom(environmentId)));
            return connection && resolveAssetUrl(connection.httpBaseUrl, path);
          },
        }).pipe(
          Effect.filterOrFail(
            (end) => end !== "gone" || importStatus(environmentId) === "failed",
            () =>
              uploadError(
                false,
                msg("The upload was interrupted, for example by a restart. Choose the file again."),
              ),
          ),
        ),
      (releases) => Effect.sync(() => releases.forEach((release) => release())),
    );

  const runUpload = Effect.fn("DataTransfer.upload")(function* (
    environmentId: EnvironmentId,
    file: DataImportFile<Body>,
    cancel: Deferred.Deferred<void>,
  ) {
    if (file.sizeBytes === 0) return yield* uploadError(false, msg("The file is empty."));
    const { uploadPath } = yield* server.startDataImport.run(registry, {
      environmentId,
      input: { sizeBytes: file.sizeBytes },
    });
    const sent = yield* Effect.result(
      Effect.raceFirst(Deferred.await(cancel), sendFile(environmentId, uploadPath, file)),
    );
    if (yield* Deferred.isDone(cancel)) {
      return { cancelled: true, failure: yield* cancelUpload(environmentId, uploadPath) };
    }
    if (Result.isFailure(sent)) {
      if (sent.failure.serverWaits) yield* cancelUpload(environmentId, uploadPath);
      return yield* sent.failure;
    }
    return { cancelled: false, failure: null };
  });

  /** Sends an export file to an environment. Also null once cancelled, or when the status tells. */
  const uploadImport = async (environmentId: EnvironmentId, file: DataImportFile<Body>) => {
    const cancel = Deferred.makeUnsafe<void>();
    registry.set(uploadAtom(environmentId), "sending");
    const ended = Effect.runPromise(
      Effect.matchCause(runUpload(environmentId, file, cancel), {
        onFailure: (cause): UploadEnd => ({ cancelled: false, failure: describe(cause) }),
        onSuccess: (end) => end,
      }),
    );
    uploads.set(environmentId, { cancel, ended });
    const { cancelled, failure } = await ended;
    uploads.delete(environmentId);
    registry.set(uploadAtom(environmentId), null);
    return cancelled ? null : failure;
  };

  /** Cancels an open import. This app's own upload stops at once, also without a connection. */
  const cancelImport = async (environmentId: EnvironmentId) => {
    const upload = uploads.get(environmentId);
    if (upload === undefined) return runAction(environmentId, { type: "cancel-import" });
    registry.set(uploadAtom(environmentId), "cancelling");
    Deferred.doneUnsafe(upload.cancel, Effect.void);
    const { cancelled, failure } = await upload.ended;
    return cancelled ? failure : null;
  };

  return { uploadAtom, runAction, switchData, uploadImport, cancelImport };
}
