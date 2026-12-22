// @effect-diagnostics nodeBuiltinImport:off -- SQLite takes the attached file as a file URL.
import * as NodeURL from "node:url";

import { DataTransferError } from "@zerocode/contracts";
import { isWindowsRenameLock, writeFileStringAtomically } from "@zerocode/shared/atomicWrite";
import * as NodeSqliteClient from "@zerocode/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import { ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION } from "../orchestration-v2/ProjectionStore.ts";
import * as DatabaseMaintenance from "../persistence/DatabaseMaintenance.ts";
import {
  EVENT_LOG_PRUNED_THROUGH,
  EVENT_LOG_PRUNE_MARK,
} from "../persistence/OrchestrationEventStore.ts";
import { isProcessAlive } from "../serverRuntimeState.ts";
import { DATABASE_NAME, SETTINGS_NAME, transferPaths, transferredFiles } from "./exportFormat.ts";
import { COMPUTER_TABLES } from "./exportTables.ts";
import { readSettingsFile, savedKeyFiles } from "./savedFiles.ts";
import { toDataTransferError } from "./transferFiles.ts";

/*
 * The server owns its files while it runs, so data is replaced at the next start, before anything
 * opens the database. `swap.json` holds the plan and how far it got: every step can run again
 * after a crash, and the replaced data is only deleted once other data has taken its place.
 */
const SwapKind = Schema.Literals(["import", "restore"]);
/** An import takes its data from `incoming`, a switch back from `previous`. */
export type SwapKind = typeof SwapKind.Type;

const SwapPlan = Schema.Struct({
  kind: SwapKind,
  phase: Schema.Literals(["prepare", "move", "finish"]),
  items: Schema.Array(
    Schema.Struct({ name: Schema.String, hadLive: Schema.Boolean, hasIncoming: Schema.Boolean }),
  ),
});
type SwapPlan = typeof SwapPlan.Type;
const SwapPlanJson = Schema.fromJsonString(SwapPlan);
const encodePlan = Schema.encodeEffect(SwapPlanJson);
const decodePlan = Schema.decodeEffect(SwapPlanJson);

const ReplacedData = Schema.fromJsonString(
  Schema.Struct({ replacedAt: Schema.String, names: Schema.Array(Schema.String) }),
);
const encodeReplacedData = Schema.encodeEffect(ReplacedData);
const decodeReplacedData = Schema.decodeEffect(ReplacedData);
const REPLACED_DATA_NAME = "replaced.json";

// An export never holds API keys. A swap moves the saved ones that its settings use, so each set
// of data keeps its own.
const KEY_PREFIX = "secrets/";

const LOCK_RETRY = { times: 10, schedule: Schedule.spaced("1 second") };
// Virus scanners and indexers hold new files open for a while.
const OPEN_FILE_RETRY = {
  times: 30,
  schedule: Schedule.spaced("500 millis"),
  while: isWindowsRenameLock,
};

export class DataSwapError extends Schema.TaggedError<DataSwapError>()("DataSwapError", {
  folder: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message() {
    return `ZeroCode could not finish or undo a data import, so it did not start. Nothing was deleted: data that is not in its usual place is in ${this.folder}. Close programs that may use that folder, such as a file manager, a terminal or a backup tool, then start ZeroCode again.`;
  }
}

const makePaths = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const live = new Map<string, string>([
    [DATABASE_NAME, config.dbPath],
    ...transferredFiles(path, config).map((item) => [item.name, item.path] as const),
  ]);
  return {
    ...transferPaths(path, config.stateDir),
    names: [...live.keys()],
    /** Where an item is while the server uses it. */
    live: (name: string) =>
      name.startsWith(KEY_PREFIX)
        ? path.join(config.secretsDir, name.slice(KEY_PREFIX.length))
        : live.get(name),
  };
});

/** The server must not start: it would run on data that may be moved away from under it. */
const orStopStart = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.flatMap(makePaths, ({ root }) =>
    Effect.mapError(effect, (cause) => new DataSwapError({ folder: root, cause })),
  );

const writePlan = Effect.fn("DataTransfer.writePlan")(function* (plan: SwapPlan) {
  const paths = yield* makePaths;
  yield* writeFileStringAtomically({
    filePath: paths.plan,
    contents: yield* encodePlan(plan),
  });
});

/** Asks the next start to put an applied import, or the data it replaced, in place. */
export const planSwap = (kind: SwapKind) => writePlan({ kind, phase: "prepare", items: [] });

/** What the last import replaced, or null. */
export const readReplacedData = Effect.gen(function* () {
  const paths = yield* makePaths;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fs.readFileString(path.join(paths.previous, REPLACED_DATA_NAME)).pipe(
    Effect.flatMap(decodeReplacedData),
    Effect.orElseSucceed(() => null),
  );
});

/** True until `settleArrivedData`: open work in data that was just swapped in must not go on. */
export const dataJustArrived = Effect.gen(function* () {
  const paths = yield* makePaths;
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.exists(paths.firstStart).pipe(Effect.orElseSucceed(() => false));
});

export const settleArrivedData = Effect.gen(function* () {
  const paths = yield* makePaths;
  const fs = yield* FileSystem.FileSystem;
  yield* fs.remove(paths.firstStart, { force: true }).pipe(Effect.ignore({ log: true }));
});

export const deleteReplacedData = Effect.gen(function* () {
  const paths = yield* makePaths;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // First what makes the folder usable, so a half deleted one is never offered again.
  yield* fs.remove(path.join(paths.previous, REPLACED_DATA_NAME), { force: true });
  yield* fs.remove(paths.previous, { recursive: true, force: true });
});

/**
 * Makes the arriving database belong to this computer: its sign-ins and links stay, and event
 * numbers go on above every number its clients have seen, so none of them keeps old threads.
 */
const adoptDatabase = Effect.fn("DataTransfer.adoptDatabase")(function* (
  kind: SwapKind,
  arriving: string,
  hasLive: boolean,
) {
  const config = yield* ServerConfig.ServerConfig;
  const sql = yield* SqlClient.SqlClient;
  if (hasLive) {
    yield* DatabaseMaintenance.lockExclusively(config.dbPath).pipe(
      Effect.retry({ ...LOCK_RETRY, while: (error) => error._tag === "DatabaseInUseError" }),
    );
  }
  yield* sql`ATTACH DATABASE ${`${NodeURL.pathToFileURL(arriving).href}?mode=rw`} AS arriving`;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      const columns = (schema: string, table: string) =>
        sql<{ readonly name: string }>`SELECT name FROM pragma_table_info(${table}, ${schema})`;
      for (const { table, replace } of COMPUTER_TABLES) {
        // The replaced data can come from an older version with other columns.
        const known = new Set((yield* columns("arriving", table)).map(({ name }) => name));
        if (known.size === 0) continue;
        const shared = (yield* columns("main", table))
          .filter(({ name }) => known.has(name))
          .map(({ name }) => `"${name}"`)
          .join(", ");
        if (replace) yield* sql`DELETE FROM arriving.${sql(table)}`;
        if (shared === "") continue;
        yield* sql.unsafe(
          `INSERT OR IGNORE INTO arriving."${table}" (${shared}) SELECT ${shared} FROM main."${table}"`,
        );
      }

      const [seen] = hasLive
        ? yield* sql<{ readonly seq: number }>`
            SELECT seq FROM main.sqlite_sequence WHERE name = 'orchestration_events'`
        : [];
      const floor = seen?.seq ?? 0;
      if (kind === "import") {
        // Counted anew: adding `floor` would double the numbers each time data moves to and fro.
        yield* sql`
          CREATE TEMP TABLE event_numbers AS
          SELECT sequence AS old, ${floor} + ROW_NUMBER() OVER (ORDER BY sequence) AS new
          FROM arriving.orchestration_events`;
        yield* sql`CREATE UNIQUE INDEX temp.event_numbers_old ON event_numbers (old)`;
        yield* sql`
          UPDATE arriving.orchestration_events
          SET payload_json = json_set(payload_json, '$.promptSequence', (
            SELECT new FROM event_numbers WHERE old = json_extract(payload_json, '$.promptSequence')
          ))
          WHERE event_type IN ('subagent.updated', 'turn-item.updated')
            AND json_extract(payload_json, '$.promptSequence') IN (SELECT old FROM event_numbers)`;
        // Through negative numbers, so no new number meets an old one.
        yield* sql`
          UPDATE arriving.orchestration_events
          SET sequence = -(SELECT new FROM event_numbers WHERE old = sequence)`;
        yield* sql`UPDATE arriving.orchestration_events SET sequence = -sequence`;
        yield* sql`
          UPDATE arriving.orchestration_v2_projection_metadata
          SET last_sequence = (
            SELECT COALESCE(MAX(sequence), 0) FROM arriving.orchestration_events
          )
          WHERE projection_name = 'thread-projections'`;
      }
      const [head] = yield* sql<{ readonly sequence: number }>`
        SELECT COALESCE(MAX(sequence), 0) AS sequence FROM arriving.orchestration_events`;
      const next = Math.max(floor, head?.sequence ?? 0) + 1;
      yield* sql`DELETE FROM arriving.sqlite_sequence WHERE name = 'orchestration_events'`;
      yield* sql`
        INSERT INTO arriving.sqlite_sequence (name, seq) VALUES ('orchestration_events', ${next})`;
      // Threads that were to go on after a restart have waited too long to start by themselves.
      yield* sql`
        DELETE FROM arriving.orchestration_v2_effect_outbox
        WHERE effect_type = 'provider-runtime.continue' AND status IN ('pending', 'running')`;
      // Neither may an agent that waits for a delegated task: the first start ends that task.
      yield* sql`
        UPDATE arriving.orchestration_v2_projection_runs
        SET payload_json = json_set(payload_json, '$.delegatedCompletion', json_object(
          'disposition', 'stopped',
          'nextGeneration',
            COALESCE(json_extract(payload_json, '$.delegatedCompletion.nextGeneration'), 1),
          'delivery', NULL))
        WHERE run_id IN (
            SELECT run_id FROM arriving.orchestration_v2_projection_subagents
            WHERE origin = 'app_owned' AND COALESCE(completion_delivery_state, '')
              NOT IN ('acknowledged', 'delivered', 'disposed'))
          AND COALESCE(json_extract(payload_json, '$.delegatedCompletion.disposition'), 'open')
            = 'open'`;
      yield* sql`
        DELETE FROM arriving.orchestration_v2_projection_metadata
        WHERE projection_name IN (${EVENT_LOG_PRUNE_MARK}, ${EVENT_LOG_PRUNED_THROUGH})`;
      yield* sql`
        INSERT INTO arriving.orchestration_v2_projection_metadata
          (projection_name, schema_version, last_sequence, updated_at)
        VALUES (${EVENT_LOG_PRUNED_THROUGH}, ${ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION}, ${next},
          ${DateTime.formatIso(yield* DateTime.now)})`;
    }),
  );
  // Only the main file moves, so everything has to be in it and not in a WAL beside it.
  for (const schema of hasLive ? ["arriving", "main"] : ["arriving"]) {
    const [mode] = yield* sql.unsafe<{ readonly journal_mode: string }>(
      `PRAGMA ${schema}.journal_mode = DELETE`,
    );
    if (mode?.journal_mode !== "delete") {
      return yield* new DataTransferError({
        reason: "Another program uses the ZeroCode database.",
      });
    }
  }
});

/** The saved API keys that a settings file uses, by their names in a swap. */
const savedKeys = Effect.fnUntraced(function* (settingsFile: string) {
  const settings = yield* readSettingsFile(settingsFile);
  if (Option.isNone(settings)) return [];
  return savedKeyFiles(settings.value).map((file) => `${KEY_PREFIX}${file}`);
});

const prepareSwap = Effect.fn("DataTransfer.prepareSwap")(function* (kind: SwapKind) {
  const paths = yield* makePaths;
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (yield* fs.exists(paths.outgoing)) {
    return yield* new DataTransferError({
      reason: `The folder ${paths.outgoing} still holds data from an earlier import. Move it away first.`,
    });
  }
  const source = kind === "import" ? paths.incoming : paths.previous;
  const hasLive = yield* fs.exists(config.dbPath);
  yield* adoptDatabase(kind, path.join(source, DATABASE_NAME), hasLive).pipe(
    Effect.provide(NodeSqliteClient.layer({ filename: hasLive ? config.dbPath : ":memory:" })),
  );

  const names = new Set(kind === "import" ? paths.names : ((yield* readReplacedData)?.names ?? []));
  const keys = new Set(yield* savedKeys(config.settingsPath));
  if (kind === "import") {
    // Its settings can use keys that are saved here, so both sets of data need a copy.
    for (const name of yield* savedKeys(path.join(source, SETTINGS_NAME))) {
      const saved = paths.live(name);
      if (saved === undefined || !(yield* fs.exists(saved))) continue;
      const copy = path.join(source, name);
      yield* fs.makeDirectory(path.dirname(copy), { recursive: true });
      yield* fs.copyFile(saved, copy);
      keys.add(name);
    }
  }
  const items = yield* Effect.forEach(new Set([...names, ...keys]), (name) =>
    Effect.all({
      name: Effect.succeed(name),
      hadLive: fs.exists(paths.live(name) ?? ""),
      hasIncoming: fs.exists(path.join(source, name)),
    }),
  );

  const now = DateTime.formatIso(yield* DateTime.now);
  for (const filePath of [paths.firstStart, paths.replacedAt]) {
    yield* writeFileStringAtomically({ filePath, contents: now });
  }
  const plan: SwapPlan = {
    kind,
    phase: "move",
    // An import leaves alone what its file does not hold; a switch back also undoes additions.
    items: items.filter(
      ({ name, hasIncoming }) => kind === "restore" || hasIncoming || keys.has(name),
    ),
  };
  yield* writePlan(plan);
  return plan;
});

const move = Effect.fnUntraced(function* (from: string, to: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.dirname(to), { recursive: true });
  yield* fs.rename(from, to).pipe(Effect.retry(OPEN_FILE_RETRY));
});

const moveItems = Effect.fn("DataTransfer.moveItems")(function* (plan: SwapPlan) {
  const paths = yield* makePaths;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const source = plan.kind === "import" ? paths.incoming : paths.previous;
  for (const { name, hadLive, hasIncoming } of plan.items) {
    const live = paths.live(name);
    if (live === undefined) continue;
    const outgoing = path.join(paths.outgoing, name);
    const incoming = path.join(source, name);
    if (hadLive && !(yield* fs.exists(outgoing))) yield* move(live, outgoing);
    if (!hasIncoming || !(yield* fs.exists(incoming))) continue;
    // The old data is out, so this is an empty folder that a start after a crash made.
    yield* fs.remove(live, { recursive: true, force: true });
    yield* move(incoming, live);
  }
});

const undoItems = Effect.fn("DataTransfer.undoItems")(function* (plan: SwapPlan) {
  const paths = yield* makePaths;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const source = plan.kind === "import" ? paths.incoming : paths.previous;
  for (const { name, hasIncoming } of plan.items.toReversed()) {
    const live = paths.live(name);
    if (live === undefined) continue;
    const outgoing = path.join(paths.outgoing, name);
    const incoming = path.join(source, name);
    if (hasIncoming && !(yield* fs.exists(incoming)) && (yield* fs.exists(live))) {
      yield* move(live, incoming);
    }
    if (yield* fs.exists(outgoing)) yield* move(outgoing, live);
  }
  yield* fs.remove(paths.outgoing, { recursive: true, force: true });
});

const finishSwap = Effect.fn("DataTransfer.finishSwap")(function* (plan: SwapPlan) {
  const paths = yield* makePaths;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.remove(paths.failure, { force: true });
  if (yield* fs.exists(paths.outgoing)) {
    yield* writeFileStringAtomically({
      filePath: path.join(paths.outgoing, REPLACED_DATA_NAME),
      contents: yield* encodeReplacedData({
        replacedAt: DateTime.formatIso(yield* DateTime.now),
        names: plan.items.map((item) => item.name),
      }),
    });
    yield* fs.remove(paths.previous, { recursive: true, force: true });
    yield* move(paths.outgoing, paths.previous);
  }
  yield* fs.remove(paths.incoming, { recursive: true, force: true });
  // Last: until then a crash repeats these steps.
  yield* fs.remove(paths.plan, { force: true });
});

/** Ends a swap that changed nothing, also on a full disk. Returns why, for people. */
const abandonSwap = Effect.fn("DataTransfer.abandonSwap")(function* (
  kind: SwapKind,
  cause: unknown,
) {
  const paths = yield* makePaths;
  const fs = yield* FileSystem.FileSystem;
  yield* Effect.logWarning("A planned data swap was given up; the data is unchanged.", { cause });
  // A plan that stays would replace this data at a later start, when nobody expects it.
  yield* fs.remove(paths.plan, { force: true }).pipe(Effect.retry(OPEN_FILE_RETRY), orStopStart);
  for (const target of [paths.firstStart, ...(kind === "import" ? [paths.incoming] : [])]) {
    yield* fs.remove(target, { recursive: true, force: true }).pipe(Effect.ignore({ log: true }));
  }
  const reason = `Your data was not changed. ${toDataTransferError("")(cause).reason.trim()}`;
  yield* fs.writeFileString(paths.failure, reason).pipe(Effect.ignore({ log: true }));
  return reason;
});

/** Deletes what a stopped server or CLI left half done. */
const removeLeftovers = Effect.fn("DataTransfer.removeLeftovers")(function* () {
  const paths = yield* makePaths;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const abandonedExports = (yield* fs.readDirectory(paths.root)).filter((name) => {
    const pid = /^export-(\d+)-/.exec(name)?.[1];
    return pid !== undefined && !isProcessAlive(Number(pid));
  });
  // Replaced data stays, unless deleting it was interrupted.
  const halfDeleted = !(yield* fs.exists(path.join(paths.previous, REPLACED_DATA_NAME)));
  yield* Effect.forEach(
    [
      paths.exports,
      paths.upload,
      paths.incoming,
      ...abandonedExports.map((name) => path.join(paths.root, name)),
      ...(halfDeleted ? [paths.previous] : []),
    ],
    (target) => fs.remove(target, { recursive: true, force: true }),
    { discard: true },
  );
});

/**
 * Carries out a planned swap, or cleans up when there is none. Runs before anything opens the
 * database. Returns why it kept the old data, or null, and fails only when neither the new nor the
 * old data could be put in place.
 */
export const runPlannedSwap = Effect.fn("DataTransfer.runPlannedSwap")(function* () {
  const paths = yield* makePaths;
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(paths.root))) return null;
  // A plan that is there but cannot be read may belong to a swap that is half done.
  const planned = yield* fs.readFileString(paths.plan).pipe(
    Effect.retry(OPEN_FILE_RETRY),
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(null),
    ),
    orStopStart,
  );
  if (planned === null) {
    yield* removeLeftovers().pipe(Effect.ignore({ log: true }));
    return null;
  }
  let plan = yield* decodePlan(planned).pipe(orStopStart);
  if (plan.phase === "prepare") {
    const prepared = yield* Effect.result(prepareSwap(plan.kind));
    if (Result.isFailure(prepared)) return yield* abandonSwap(plan.kind, prepared.failure);
    plan = prepared.success;
  }
  if (plan.phase === "move") {
    // Undone unless this is recorded: a later start would move data that has been in use since.
    const moved = yield* Effect.result(
      moveItems(plan).pipe(Effect.andThen(writePlan({ ...plan, phase: "finish" }))),
    );
    if (Result.isFailure(moved)) {
      yield* undoItems(plan).pipe(orStopStart);
      return yield* abandonSwap(plan.kind, moved.failure);
    }
  }
  // The new data is in place, so a problem here only waits for the next start.
  yield* finishSwap(plan).pipe(Effect.ignore({ log: true }));
  return null;
});
