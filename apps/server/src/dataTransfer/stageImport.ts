// @effect-diagnostics nodeBuiltinImport:off -- Effect has no zstd stream.
import * as NodeZlib from "node:zlib";

import type { DataImportReview, ProjectId } from "@zerocode/contracts";
import * as HostProcess from "@zerocode/shared/HostProcess";
import * as NodeSqliteClient from "@zerocode/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import { BUILD_MIGRATION_HEAD, recordedMigrations } from "../persistence/databaseMigrationHead.ts";
import * as DatabaseMigrationProgress from "../persistence/DatabaseMigrationProgress.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { cleanImport } from "./cleanImport.ts";
import {
  damagedExport,
  DATABASE_NAME,
  EXPORT_APPLICATION_ID,
  EXPORT_FORMAT_VERSION,
  type ExportManifest,
  ExportManifestJson,
  FILES_TABLE_SQL,
  MANIFEST_NAME,
  newerExport,
  notAnExport,
  transferPaths,
  transferredFiles,
} from "./exportFormat.ts";
import {
  folderIdentity,
  folderName,
  homeFolderMoves,
  isScratchProjectFolder,
  makeRelocatePath,
} from "./relocatePath.ts";
import { isReadable, readLiveSettings } from "./savedFiles.ts";
import { countBytes, type ReportProgress, requireFreeSpace, streamFile } from "./transferFiles.ts";

export interface StagedImport {
  readonly manifest: ExportManifest;
  readonly review: DataImportReview;
}

const decodeManifest = Schema.decodeEffect(ExportManifestJson);

const ZSTD_MAGIC = 0xfd2fb528;
const SQLITE_HEADER_BYTES = 100;
// Holds zstd's first block, which is at most 128 KiB.
const FILE_START_BYTES = 256 * 1024;
// Where the bar stands once the file is unpacked, as timed on a 2 GB export.
const UNPACKED = 0.8;

const unpackStart = async (start: Uint8Array): Promise<Uint8Array> => {
  const unpacker = NodeZlib.createZstdDecompress();
  unpacker.end(start);
  // Leaving the loop destroys the stream, so a file built to unpack without end does no harm.
  for await (const chunk of unpacker) return chunk as Uint8Array;
  throw notAnExport();
};

/** Recognizes an export by its first bytes, before anything else of the file is needed. */
export const readExportHeader = Effect.fn("DataTransfer.readExportHeader")(function* (
  source: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const start = Buffer.from(
    Option.getOrElse(
      yield* fs.open(source).pipe(
        Effect.flatMap((file) => file.readAlloc(FILE_START_BYTES)),
        Effect.scoped,
      ),
      () => new Uint8Array(),
    ),
  );
  if (start.length < SQLITE_HEADER_BYTES) return yield* notAnExport();
  const compressed = start.readUInt32LE(0) === ZSTD_MAGIC;
  const header = compressed
    ? Buffer.from(yield* Effect.tryPromise({ try: () => unpackStart(start), catch: notAnExport }))
    : start;
  if (
    header.length < SQLITE_HEADER_BYTES ||
    header.toString("latin1", 0, 16) !== "SQLite format 3\0" ||
    header.readUInt32BE(68) !== EXPORT_APPLICATION_ID
  ) {
    return yield* notAnExport();
  }
  if (header.readUInt32BE(60) > EXPORT_FORMAT_VERSION) return yield* newerExport();
  const pageSize = header.readUInt16BE(16);
  return {
    compressed,
    databaseBytes: (pageSize === 1 ? 65_536 : pageSize) * header.readUInt32BE(28),
  };
});

const unpackDatabase = Effect.fn("DataTransfer.unpackDatabase")(function* (
  source: string,
  database: string,
  onProgress: ReportProgress,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { compressed, databaseBytes } = yield* readExportHeader(source);
  yield* requireFreeSpace(path.dirname(database), databaseBytes, "Importing");
  yield* streamFile({
    from: source,
    stages: [
      ...(compressed ? [NodeZlib.createZstdDecompress({ chunkSize: 1024 * 1024 })] : []),
      countBytes((total) => {
        if (total > databaseBytes) throw damagedExport();
        onProgress((UNPACKED * total) / databaseBytes);
      }),
    ],
    to: database,
    failure: "The file could not be unpacked.",
  });
  // A file that was cut off unpacks without an error.
  if (Number((yield* fs.stat(database)).size) !== databaseBytes) return yield* damagedExport();
  const recorded = recordedMigrations(database);
  if (recorded === null) return yield* damagedExport();
  if (recorded.some(({ id }) => id > BUILD_MIGRATION_HEAD)) return yield* newerExport();
  return databaseBytes;
});

/** Moves the files out of the database, by the names an export uses and no others. */
const unpackFiles = Effect.fn("DataTransfer.unpackFiles")(function* (
  incoming: string,
  databaseBytes: number,
) {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sql = yield* SqlClient.SqlClient;
  const refused =
    (yield* HostProcess.Platform) === "win32"
      ? /^\.{0,2}$|[\\:<>"|?*\p{Cc}]|[. ]$/u
      : /^\.{0,2}$|[\\:\0]/;
  const items = transferredFiles(path, config);
  const [table] = yield* sql<{ readonly sql: string | null }>`
    SELECT sql FROM sqlite_schema WHERE name = 'sqlar'`;
  if (table?.sql !== FILES_TABLE_SQL) return yield* notAnExport();
  const [total] = yield* sql<{ readonly bytes: number | null }>`
    SELECT SUM(OCTET_LENGTH(data)) AS bytes FROM sqlar`;
  yield* requireFreeSpace(incoming, total?.bytes ?? 0, "Importing");
  // The files are part of the database, but a crafted one can name the same bytes many times.
  let bytesLeft = databaseBytes;
  const read = Effect.fnUntraced(function* (name: string) {
    const [row] = yield* sql<{ readonly data: Uint8Array | null }>`
      SELECT CAST(data AS BLOB) AS data FROM sqlar WHERE name = ${name}`;
    const data = row?.data ?? new Uint8Array();
    bytesLeft -= data.byteLength;
    return bytesLeft < 0 ? yield* damagedExport() : data;
  });
  const manifest = yield* read(MANIFEST_NAME).pipe(
    Effect.flatMap((data) => decodeManifest(new TextDecoder().decode(data))),
    Effect.catchTags({ SchemaError: () => Effect.fail(damagedExport()) }),
  );
  const names = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlar WHERE typeof(name) = 'text'`;
  for (const { name } of names) {
    if (name === MANIFEST_NAME) continue;
    const segments = name.split("/");
    if (
      !items.some((item) => name === item.name || name.startsWith(`${item.name}/`)) ||
      segments.some((segment) => refused.test(segment))
    ) {
      yield* Effect.logWarning("Left a file out of the import.", { name });
      continue;
    }
    const target = path.join(incoming, ...segments);
    yield* fs.makeDirectory(path.dirname(target), { recursive: true });
    yield* fs.writeFile(target, yield* read(name), { mode: 0o600 });
    // The version that wrote the export could read it.
    if (!(yield* isReadable(name, target))) return yield* newerExport();
  }
  yield* sql`DROP TABLE sqlar`;
  yield* sql`PRAGMA application_id = 0`;
  yield* sql`PRAGMA user_version = 0`;
  return manifest;
});

const readReview = Effect.fn("DataTransfer.readReview")(function* (manifest: ExportManifest) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sql = yield* SqlClient.SqlClient;
  const platform = yield* HostProcess.Platform;
  const home = yield* HostProcess.HomeDirectory;
  const { addProjectBaseDirectory } = yield* readLiveSettings;
  const relocate = makeRelocatePath(yield* homeFolderMoves(manifest), manifest.platform, platform);
  const isFolder = (folder: string) =>
    path.isAbsolute(folder)
      ? fs.stat(folder).pipe(
          Effect.map((info) => info.type === "Directory"),
          Effect.orElseSucceed(() => false),
        )
      : Effect.succeed(false);
  const findFolders = Effect.fnUntraced(function* (sourceFolder: string) {
    const name = folderName(sourceFolder, manifest.platform);
    const moved = relocate(sourceFolder);
    const inBase = addProjectBaseDirectory === "" ? [] : [path.join(addProjectBaseDirectory, name)];
    // A folder outside the old home has no counterpart on another kind of system.
    const foreign =
      moved === sourceFolder && (manifest.platform === "win32") !== (platform === "win32");
    return {
      existing: yield* Effect.filter([sourceFolder, moved, ...inBase], isFolder),
      expected: foreign ? path.join(home, name) : moved,
    };
  });
  const rows = yield* sql<{
    readonly projectId: ProjectId;
    readonly title: string;
    readonly sourceFolder: string;
    readonly threadCount: number;
  }>`
    SELECT
      project.project_id AS "projectId",
      project.title,
      project.workspace_root AS "sourceFolder",
      (
        SELECT COUNT(*) FROM orchestration_v2_projection_threads AS thread
        WHERE thread.project_id = project.project_id AND thread.deleted_at IS NULL
          AND json_extract(thread.payload_json, '$.lineage.relationshipToParent') IS NOT 'subagent'
      ) AS "threadCount"
    FROM projection_projects AS project
    WHERE project.deleted_at IS NULL
    ORDER BY project.title COLLATE NOCASE`;
  const choices = yield* Effect.forEach(
    rows.filter((row) => !isScratchProjectFolder(row.sourceFolder, manifest)),
    (row) => Effect.map(findFolders(row.sourceFolder), (folders) => ({ row, ...folders })),
    { concurrency: 8 },
  );
  // Two projects cannot share a folder, and those with the same name could lead to one.
  const taken = new Set<string>();
  const isFree = (folder: string) => !taken.has(folderIdentity(folder, platform));
  return {
    sourceLabel: manifest.label,
    exportedAt: manifest.exportedAt,
    threadCount: rows.reduce((total, row) => total + row.threadCount, 0),
    projects: choices.map(({ row, existing, expected }) => {
      const found = existing.map((folder) => path.resolve(folder)).find(isFree);
      let folder = found ?? expected;
      for (let copy = 2; !isFree(folder); copy += 1) folder = `${expected}-${copy}`;
      taken.add(folderIdentity(folder, platform));
      return { ...row, folder, folderFound: found !== undefined };
    }),
  } satisfies DataImportReview;
});

/**
 * Unpacks an export next to the live data, migrates it to this version and takes out what must not
 * come along. Nothing live changes until `applyImport` and the swap that follows it.
 */
export const stageImport = Effect.fn("DataTransfer.stageImport")(function* (
  source: string,
  onProgress: ReportProgress = () => {},
) {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { incoming } = transferPaths(path, config.stateDir);
  yield* fs.remove(incoming, { recursive: true, force: true });
  yield* fs.makeDirectory(incoming, { recursive: true });
  return yield* Effect.gen(function* () {
    const database = path.join(incoming, DATABASE_NAME);
    const databaseBytes = yield* unpackDatabase(source, database, onProgress);
    const manifest = yield* unpackFiles(incoming, databaseBytes).pipe(
      Effect.provide(NodeSqliteClient.layer({ filename: database, writerWorker: true })),
    );
    const review = yield* cleanImport.pipe(
      Effect.andThen(readReview(manifest)),
      Effect.provide(
        Sqlite.layerFromPath(database).pipe(
          // Its own progress: the server's is what clients show while the live database migrates.
          Layer.provide(Layer.fresh(DatabaseMigrationProgress.layer)),
        ),
      ),
    );
    onProgress(1);
    return { manifest, review } satisfies StagedImport;
  }).pipe(
    Effect.onError(() =>
      fs.remove(incoming, { recursive: true, force: true }).pipe(Effect.ignore({ log: true })),
    ),
  );
});
