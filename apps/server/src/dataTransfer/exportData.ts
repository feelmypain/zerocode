// @effect-diagnostics nodeBuiltinImport:off -- Effect has no zstd stream.
import * as NodeURL from "node:url";
import * as NodeZlib from "node:zlib";

import { DataTransferError } from "@zerocode/contracts";
import * as HostProcess from "@zerocode/shared/HostProcess";
import * as NodeSqliteClient from "@zerocode/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import { alwaysKeptEvent } from "../orchestration-v2/ProjectionMaintenance.ts";
import { finishDatabaseCopy, readSourceSchema } from "../persistence/databaseCopy.ts";
import * as DatabaseMaintenance from "../persistence/DatabaseMaintenance.ts";
import { encodeSettingsFile, redactServerSettingsForClient } from "../serverSettings.ts";
import { managedWorktreesDirectories } from "../worktreesDirectory.ts";
import {
  DATABASE_NAME,
  EXPORT_APPLICATION_ID,
  EXPORT_FILE_SUFFIX,
  EXPORT_FORMAT_VERSION,
  ExportManifestJson,
  FILES_TABLE_SQL,
  MANIFEST_NAME,
  SETTINGS_NAME,
  SSH_CATALOG_NAMES,
  transferPaths,
  transferredFiles,
} from "./exportFormat.ts";
import { EXPORTED_TABLES, WITHHELD_COLUMNS } from "./exportTables.ts";
import {
  encodeSshHosts,
  readEnvironmentId,
  readLiveSettings,
  readSettingsFile,
  readSshHosts,
} from "./savedFiles.ts";
import { countBytes, type ReportProgress, requireFreeSpace, streamFile } from "./transferFiles.ts";

// Rows per statement: progress keeps moving, and a cancelled export stops within one of them.
const COPY_WINDOW_ROWS = 2000;
// Where the bar stands when each part ends, as timed on a 2.9 GB database.
const ROWS_COPIED = 0.5;
const INDEXES_BUILT = 0.8;
const FILES_ADDED = 0.85;

const encodeManifest = Schema.encodeEffect(ExportManifestJson);

export const exportFileName = Effect.map(
  DateTime.now,
  (now) => `zerocode-export-${DateTime.formatIso(now).slice(0, 10)}${EXPORT_FILE_SUFFIX}`,
);

const copyEvents = Effect.fn("DataTransfer.copyEvents")(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TEMP TABLE kept_events (sequence INTEGER PRIMARY KEY)`;
  yield* sql`
    INSERT INTO kept_events
    SELECT event.sequence FROM src.orchestration_events AS event WHERE ${alwaysKeptEvent(sql)}`;
  yield* sql`
    INSERT OR IGNORE INTO kept_events
    SELECT MAX(sequence) FROM src.orchestration_events GROUP BY aggregate_kind, stream_id`;
  // These rows borrow their prompt from an older event.
  yield* sql`
    INSERT OR IGNORE INTO kept_events
    SELECT json_extract(event.payload_json, '$.promptSequence')
    FROM kept_events JOIN src.orchestration_events AS event USING (sequence)
    WHERE event.event_type IN ('subagent.updated', 'turn-item.updated')
      AND json_type(event.payload_json, '$.promptSequence') = 'integer'`;
  yield* sql`
    INSERT INTO main.orchestration_events
    SELECT event.* FROM kept_events JOIN src.orchestration_events AS event USING (sequence)`;
  yield* sql`DROP TABLE kept_events`;
});

/** Copies into the open database, table by table, so rows that stay behind never reach the file. */
const copyDatabase = Effect.fn("DataTransfer.copyDatabase")(function* (
  source: string,
  onProgress: ReportProgress,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`PRAGMA foreign_keys = OFF`;
  yield* sql`PRAGMA auto_vacuum = INCREMENTAL`;
  // A failed export deletes the file, so nothing would read a journal.
  yield* sql`PRAGMA journal_mode = OFF`;
  yield* sql`PRAGMA synchronous = OFF`;
  yield* sql`PRAGMA temp_store = MEMORY`;
  yield* sql`PRAGMA cache_size = -65536`;
  yield* sql`ATTACH DATABASE ${`${NodeURL.pathToFileURL(source).href}?mode=ro`} AS src`;
  // One transaction reads one moment of the live database while the server keeps writing.
  yield* sql.withTransaction(
    Effect.gen(function* () {
      const schema = yield* readSourceSchema();
      // The workflow engine creates its own journal tables, and no run continues elsewhere.
      const tables = schema.tables.filter((table) => !table.name.startsWith("cluster_"));
      const kept = new Set(tables.map((table) => table.name));
      for (const table of tables) yield* sql.unsafe(table.sql).unprepared;

      const copies: Array<Effect.Effect<unknown, SqlError, SqlClient.SqlClient>> = [];
      for (const { name, virtual } of tables) {
        if (virtual || EXPORTED_TABLES[name] !== "copy") continue;
        if (name === "orchestration_events") {
          copies.push(copyEvents());
          continue;
        }
        const withheld = WITHHELD_COLUMNS[name] ?? [];
        const columns = yield* sql<{ readonly name: string }>`
          SELECT name FROM pragma_table_info(${name}, 'src') ORDER BY cid`;
        const selected = columns
          .map((column) => (withheld.includes(column.name) ? "NULL" : `"${column.name}"`))
          .join(", ");
        const copy = `INSERT INTO main."${name}" SELECT ${selected} FROM src."${name}"`;
        const [layout] = yield* sql<{ readonly wr: number }>`
          SELECT wr FROM pragma_table_list(${name}) WHERE schema = 'src'`;
        if (layout?.wr === 1) {
          copies.push(sql.unsafe(copy));
          continue;
        }
        const [range] = yield* sql.unsafe<{ low: number | null; high: number | null }>(
          `SELECT (SELECT MIN(rowid) FROM src."${name}") AS low, (SELECT MAX(rowid) FROM src."${name}") AS high`,
        );
        if (range?.low == null || range.high == null) continue;
        for (let from = range.low; from <= range.high; from += COPY_WINDOW_ROWS) {
          copies.push(
            sql.unsafe(`${copy} WHERE rowid >= ? AND rowid < ?`, [from, from + COPY_WINDOW_ROWS]),
          );
        }
      }
      for (const [index, copy] of copies.entries()) {
        yield* copy;
        onProgress((ROWS_COPIED * (index + 1)) / copies.length);
      }

      const indexesAndTriggers = schema.indexesAndTriggers.filter((entry) => kept.has(entry.table));
      let built = 0;
      yield* finishDatabaseCopy(indexesAndTriggers, () => {
        built += 1;
        onProgress(
          ROWS_COPIED + ((INDEXES_BUILT - ROWS_COPIED) * built) / indexesAndTriggers.length,
        );
      });
    }),
  );
  yield* sql`DETACH DATABASE src`;
});

const listFiles = Effect.fn("DataTransfer.listFiles")(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const found: Array<{ readonly name: string; readonly path: string }> = [];
  for (const item of transferredFiles(path, config)) {
    const info = yield* fs.stat(item.path).pipe(Effect.option);
    if (Option.isNone(info)) continue;
    if (info.value.type === "File") found.push(item);
    if (info.value.type !== "Directory") continue;
    for (const entry of yield* fs.readDirectory(item.path, { recursive: true })) {
      const segments = entry.split(path.sep);
      // Dependencies are installed again, and a `.part` file is an upload still on its way.
      if (segments.includes("node_modules") || entry.endsWith(".part")) continue;
      found.push({
        name: [item.name, ...segments].join("/"),
        path: path.join(item.path, entry),
      });
    }
  }
  const files = yield* Effect.forEach(
    found,
    (file) =>
      fs.stat(file.path).pipe(
        Effect.map((info) => (info.type === "File" ? [{ ...file, bytes: Number(info.size) }] : [])),
        // Gone since the listing.
        Effect.orElseSucceed(() => []),
      ),
    { concurrency: 16 },
  );
  return files.flat();
});

/** A file as it goes into the export: without the secrets that settings and SSH hosts hold. */
const readExportedFile = Effect.fn("DataTransfer.readExportedFile")(function* (file: {
  readonly name: string;
  readonly path: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const encoder = new TextEncoder();
  // As it is, the file could give away a secret; left out, its settings would be missed later.
  const unreadable = () =>
    new DataTransferError({
      reason: `ZeroCode cannot read ${file.path}. Correct that file or delete it, then export again.`,
    });
  if (file.name === SETTINGS_NAME) {
    const settings = yield* readSettingsFile(file.path);
    if (Option.isNone(settings)) return yield* unreadable();
    return encoder.encode(
      yield* encodeSettingsFile(
        redactServerSettingsForClient(settings.value, {
          secretReferences: true,
          httpUsageLimitSources: true,
        }),
      ),
    );
  }
  if (SSH_CATALOG_NAMES.some((name) => name === file.name)) {
    const saved = yield* readSshHosts(file.path);
    if (Option.isNone(saved)) return yield* unreadable();
    return encoder.encode(yield* encodeSshHosts({ ...saved.value, keys: [] }));
  }
  return yield* fs.readFile(file.path);
});

const makeManifest = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  return yield* encodeManifest({
    exportedAt: DateTime.formatIso(yield* DateTime.now),
    appVersion: packageJson.version,
    label: (yield* HostProcess.Hostname).replace(/\.local$/i, ""),
    environmentId: yield* readEnvironmentId,
    platform: yield* HostProcess.Platform,
    homeDirectory,
    baseDirectory: path.resolve(config.baseDir),
    worktreesDirectories: managedWorktreesDirectories(
      yield* readLiveSettings,
      path.resolve(config.worktreesDir),
      path,
      homeDirectory,
    ),
  });
});

const addFiles = Effect.fn("DataTransfer.addFiles")(function* (
  files: ReadonlyArray<{ readonly name: string; readonly path: string }>,
  onProgress: ReportProgress,
) {
  const sql = yield* SqlClient.SqlClient;
  const addedAt = Math.floor(DateTime.toEpochMillis(yield* DateTime.now) / 1000);
  const add = (name: string, data: Uint8Array) => sql`
    INSERT INTO sqlar (name, mode, mtime, sz, data)
    VALUES (${name}, ${0o100600}, ${addedAt}, ${data.byteLength}, ${data})`;
  yield* sql.unsafe(FILES_TABLE_SQL);
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* add(MANIFEST_NAME, new TextEncoder().encode(yield* makeManifest));
      for (const [index, file] of files.entries()) {
        const data = yield* readExportedFile(file).pipe(
          Effect.catchIf(
            (error) => error._tag === "PlatformError" && error.reason._tag === "NotFound",
            () => Effect.succeed(null),
          ),
        );
        if (data !== null) yield* add(file.name, data);
        onProgress(INDEXES_BUILT + ((FILES_ADDED - INDEXES_BUILT) * (index + 1)) / files.length);
      }
    }),
  );
  yield* sql.unsafe(`PRAGMA application_id = ${EXPORT_APPLICATION_ID}`);
  yield* sql.unsafe(`PRAGMA user_version = ${EXPORT_FORMAT_VERSION}`);
});

/** Writes this server's data to one file. Safe while a server runs: it only reads. */
export const exportData = Effect.fn("DataTransfer.exportData")(function* (
  destination: string,
  onProgress: ReportProgress = () => {},
) {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!(yield* fs.exists(config.dbPath))) {
    return yield* new DatabaseMaintenance.DatabaseMissingError({ path: config.dbPath });
  }
  const { root } = transferPaths(path, config.stateDir);
  yield* fs.makeDirectory(root, { recursive: true });
  const files = yield* listFiles();
  const fileBytes = files.reduce((total, file) => total + file.bytes, 0);
  const databaseBytes = Number((yield* fs.stat(config.dbPath)).size);
  // Files are held twice for a moment: in the plain copy and in the compressed one.
  yield* requireFreeSpace(root, databaseBytes + 2 * fileBytes, "Exporting");
  // The process id lets a later start tell an abandoned export from a running one.
  const work = yield* fs.makeTempDirectoryScoped({
    directory: root,
    prefix: `export-${process.pid}-`,
  });
  const database = path.join(work, DATABASE_NAME);
  yield* copyDatabase(config.dbPath, onProgress).pipe(
    Effect.andThen(addFiles(files, onProgress)),
    // Per-row spans would flood the server trace.
    Effect.withTracerEnabled(false),
    Effect.provide(
      NodeSqliteClient.layer({ filename: database, writerWorker: true, checkpointWorker: false }),
    ),
  );
  const partial = `${destination}.partial`;
  const exportedBytes = Number((yield* fs.stat(database)).size);
  yield* streamFile({
    from: database,
    stages: [
      countBytes((total) => onProgress(FILES_ADDED + ((1 - FILES_ADDED) * total) / exportedBytes)),
      NodeZlib.createZstdCompress({
        params: {
          [NodeZlib.constants.ZSTD_c_compressionLevel]: 3,
          // Threads repeat tool output far apart: 12% smaller on a 2 GB export.
          [NodeZlib.constants.ZSTD_c_enableLongDistanceMatching]: 1,
          // Unpacking then notices a damaged file.
          [NodeZlib.constants.ZSTD_c_checksumFlag]: 1,
        },
      }),
    ],
    to: partial,
    failure: "The export could not be written.",
  }).pipe(
    Effect.andThen(fs.rename(partial, destination)),
    Effect.onError(() => fs.remove(partial, { force: true }).pipe(Effect.ignore)),
  );
}, Effect.scoped);
