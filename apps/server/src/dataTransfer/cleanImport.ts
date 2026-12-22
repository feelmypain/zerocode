import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as References from "effect/References";
import * as SqlClient from "effect/sql/SqlClient";

import { unwatchPullRequests } from "../persistence/databaseCopy.ts";
import * as DatabaseMigrationProgress from "../persistence/DatabaseMigrationProgress.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { END_STEP } from "../workflows/workflow.ts";
import { damagedExport } from "./exportFormat.ts";
import { EXPORTED_TABLES, WITHHELD_COLUMNS } from "./exportTables.ts";

const STOPPED_DETAIL = "Stopped when this data moved to another computer.";

const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;

const readSchema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Leaves out computed columns, which could stand in for real ones.
  const columns = yield* sql<{
    readonly table: string;
    readonly type: string;
    readonly column: string;
  }>`
    SELECT found.name AS "table", found.type, info.name AS "column"
    FROM pragma_table_list AS found JOIN pragma_table_info(found.name) AS info
    WHERE found.schema = 'main' AND found.name NOT LIKE 'sqlite_%'`;
  const code = yield* sql<{ readonly type: string; readonly name: string; readonly sql: string }>`
    SELECT type, name, sql FROM sqlite_schema WHERE type IN ('trigger', 'view')`;
  return { columns, code };
});

/** What a database that this version creates looks like. */
const readNewSchema = readSchema.pipe(
  Effect.provide(
    Layer.fresh(Sqlite.layerMemory).pipe(
      Layer.provide(Layer.fresh(DatabaseMigrationProgress.layer)),
      Layer.provide(Layer.succeed(References.MinimumLogLevel, "Warn")),
    ),
  ),
);

/**
 * Makes a migrated import look like a database that this version filled itself. Triggers run on
 * every write, and rows an export leaves out can start work or let someone in, so none of either
 * comes from the file.
 */
const removeForeignParts = Effect.fn("DataTransfer.removeForeignParts")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const expected = yield* readNewSchema;
  for (const { type, name } of (yield* readSchema).code) {
    yield* sql.unsafe(`DROP ${type} ${quoted(name)}`);
  }
  const { columns } = yield* readSchema;
  const found = new Set(columns.map(({ table, type, column }) => `${type} ${table}.${column}`));
  if (expected.columns.some((own) => !found.has(`${own.type} ${own.table}.${own.column}`))) {
    return yield* damagedExport();
  }
  const known = new Set(expected.columns.map(({ table }) => table));
  const unknown = new Set(
    columns
      .filter(({ table, type }) => type === "table" && !known.has(table))
      .map((own) => own.table),
  );
  for (const table of unknown) yield* sql.unsafe(`DROP TABLE ${quoted(table)}`);
  for (const [table, rows] of Object.entries(EXPORTED_TABLES)) {
    if (rows === "skip") yield* sql`DELETE FROM ${sql(table)}`;
  }
  for (const [table, withheld] of Object.entries(WITHHELD_COLUMNS)) {
    for (const column of withheld) yield* sql`UPDATE ${sql(table)} SET ${sql(column)} = NULL`;
  }
  for (const own of expected.code) yield* sql.unsafe(own.sql).unprepared;
});

/** Switches off whatever this server would go on with by itself: the old computer may do it too. */
const stopStoredWork = Effect.fn("DataTransfer.stopStoredWork")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const now = DateTime.formatIso(yield* DateTime.now);
  yield* sql`UPDATE scheduled_tasks SET enabled = 0, next_run_at = NULL`;
  // Kept, but off: without the entry, a limit that resets today would be armed again.
  yield* sql`
    UPDATE orchestration_v2_projection_threads
    SET payload_json = json_set(payload_json,
      '$.limitRecovery.autoResume', json('false'), '$.limitRecovery.snooze', json('false'))
    WHERE json_type(payload_json, '$.limitRecovery') = 'object'`;
  yield* unwatchPullRequests(sql);
  yield* sql`
    UPDATE workflow_runs
    SET status = 'stopped', detail = ${STOPPED_DETAIL}, updated_at = ${now}, ended_at = ${now}
    WHERE ended_at IS NULL`;
  yield* sql`
    UPDATE workflow_steps SET status = 'failed', detail = ${STOPPED_DETAIL}, ended_at = ${now}
    WHERE status = 'running'`;
  // The server runs the cleanup of a cancelled run until it has worked, and that can delete what
  // the old computer still uses.
  yield* sql`
    UPDATE workflow_runs SET status = 'stopped'
    WHERE status = 'cancelled' AND run_id NOT IN (
      SELECT run_id FROM workflow_steps WHERE name = ${END_STEP} AND status = 'completed')`;
});

/** Leaves only stored data in an unpacked and migrated import. */
export const cleanImport = Effect.flatMap(SqlClient.SqlClient, (sql) =>
  sql.withTransaction(removeForeignParts().pipe(Effect.andThen(stopStoredWork()))),
);
