import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { rebuildMessageSearch } from "../orchestration-v2/messageSearchIndex.ts";

const FTS5_SHADOW_SUFFIXES = ["_data", "_idx", "_content", "_docsize", "_config"];

/**
 * Reads the schema of the database attached as `src`. FTS5 makes its shadow tables itself and
 * contentless rows cannot be copied, so `tables` leaves the shadow tables out and marks the
 * virtual ones: create those empty, and `finishDatabaseCopy` fills the index.
 */
export const readSourceSchema = Effect.fn("databaseCopy.readSourceSchema")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const entries = yield* sql<{ type: string; name: string; table: string; sql: string }>`
    SELECT type, name, tbl_name AS "table", sql FROM src.sqlite_master
    WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
    ORDER BY rowid`;
  const virtualNames = entries
    .filter((entry) => entry.type === "table" && /^CREATE VIRTUAL TABLE/i.test(entry.sql))
    .map((entry) => entry.name);
  const shadowNames = new Set(
    virtualNames.flatMap((name) => FTS5_SHADOW_SUFFIXES.map((suffix) => name + suffix)),
  );
  return {
    tables: entries
      .filter((entry) => entry.type === "table" && !shadowNames.has(entry.name))
      .map((entry) => ({ ...entry, virtual: virtualNames.includes(entry.name) })),
    indexesAndTriggers: entries.filter((entry) => entry.type !== "table"),
  };
});

/** Builds what a copy leaves for last: row counters, indexes, triggers and the search index. */
export const finishDatabaseCopy = Effect.fn("databaseCopy.finishDatabaseCopy")(function* (
  indexesAndTriggers: ReadonlyArray<{ readonly sql: string }>,
  onStep: () => void = () => {},
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DELETE FROM main.sqlite_sequence`;
  yield* sql`INSERT INTO main.sqlite_sequence SELECT name, seq FROM src.sqlite_sequence`;
  for (const entry of indexesAndTriggers) {
    yield* sql.unsafe(entry.sql).unprepared;
    onStep();
  }
  yield* rebuildMessageSearch(sql);
});

/** A copied thread must not go on watching pull requests that the original still watches. */
export const unwatchPullRequests = (sql: SqlClient.SqlClient) => sql`
  UPDATE orchestration_v2_projection_threads
  SET payload_json = json_set(payload_json, '$.pullRequests', json((
    SELECT json_group_array(json_remove(link.value, '$.watch') ORDER BY link.key)
    FROM json_each(payload_json, '$.pullRequests') AS link)))
  WHERE EXISTS (
    SELECT 1 FROM json_each(payload_json, '$.pullRequests') AS link
    WHERE json_extract(link.value, '$.watch') IS NOT NULL)`;
