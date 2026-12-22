// @effect-diagnostics nodeBuiltinImport:off -- Tests edit an export's raw bytes.
import * as NodeZlib from "node:zlib";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { ProjectId, type ServerSettingsPatch } from "@zerocode/contracts";
import * as HostProcess from "@zerocode/shared/HostProcess";
import * as NodeSqliteClient from "@zerocode/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import { applyImport, checkFolders } from "./applyImport.ts";
import { exportData } from "./exportData.ts";
import { DATABASE_NAME, transferPaths } from "./exportFormat.ts";
import { stageImport } from "./stageImport.ts";
import { planSwap, runPlannedSwap } from "./swapData.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export const AT = "2026-12-01T10:00:00.000Z";
export const app = ProjectId.make("project-app");
export const lost = ProjectId.make("project-lost");

/** A home folder with its own ZeroCode data, as if it were another computer. */
export const makeComputer = Effect.fn(function* (name: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: `zerocode-${name}-` });
  const home = yield* fs.realPath(root);
  const baseDir = path.join(home, ".zerocode");
  const stateDir = path.join(baseDir, "userdata");
  yield* fs.makeDirectory(stateDir, { recursive: true });
  const on = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provide(ServerConfig.layerTest(home, baseDir)),
      Effect.provideService(HostProcess.HomeDirectory, home),
    );
  const dbPath = path.join(stateDir, DATABASE_NAME);
  const settings = <A, E, R>(
    use: (service: ServerSettings.ServerSettingsService["Service"]) => Effect.Effect<A, E, R>,
  ) =>
    Effect.flatMap(ServerSettings.ServerSettingsService, (service) =>
      Effect.andThen(service.start, use(service)),
    ).pipe(
      Effect.provide(
        ServerSettings.layer.pipe(
          Layer.provide(Layer.merge(ServerSecretStore.layer, ManagedPolicy.layerTest())),
          Layer.provide(Sqlite.layerFromPath(dbPath)),
          Layer.provide(NodeCrypto.layer),
        ),
      ),
      on,
    );
  return {
    home,
    baseDir,
    stateDir,
    dbPath,
    paths: transferPaths(path, stateDir),
    write: Effect.fnUntraced(function* (file: string, text: string) {
      const target = path.join(stateDir, file);
      yield* fs.makeDirectory(path.dirname(target), { recursive: true });
      yield* fs.writeFileString(target, text);
    }),
    read: (file: string) => fs.readFileString(path.join(stateDir, file)),
    on,
    /** Migrates like a server start. */
    start: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(Effect.provide(Sqlite.layerFromPath(dbPath))),
    query: <Row extends object>(statement: string) =>
      Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe<Row>(statement)).pipe(
        Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })),
      ),
    /** What a server here works with, saved keys included. */
    settings: settings((service) => service.getSettings),
    changeSettings: (patch: ServerSettingsPatch) =>
      settings((service) => service.updateSettings(patch)),
  };
});
export type Computer = Effect.Success<ReturnType<typeof makeComputer>>;

export const addProject = Effect.fnUntraced(function* (id: string, title: string, folder: string) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO projection_projects
    (project_id, title, workspace_root, scripts_json, created_at, updated_at)
    VALUES (${id}, ${title}, ${folder}, '[]', ${AT}, ${AT})`;
});

const addThread = Effect.fnUntraced(function* (id: string, projectId: string, payload: object) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO orchestration_v2_projection_threads
    (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
    VALUES (${id}, ${projectId}, ${id}, 'codex', 'full-access', 'default', ${AT}, ${AT}, ${encodeJson(payload)})`;
});

const addEvent = Effect.fnUntraced(function* (
  sequence: number,
  stream: string,
  type: string,
  payload: object = {},
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO orchestration_events
    (sequence, event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at, actor_kind, payload_json, metadata_json, application_event_version)
    VALUES (${sequence}, ${`event-${stream}-${sequence}`}, 'thread', ${stream}, ${sequence}, ${type}, ${AT}, 'server', ${encodeJson(payload)}, '{}', 2)`;
});

export const addSession = Effect.fnUntraced(function* (id: string) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO auth_sessions (session_id, subject, scopes, method, issued_at, expires_at)
    VALUES (${id}, 'owner', '[]', 'pairing', ${AT}, ${AT})`;
});

export const SECRETS = [
  "sk-typed-into-settings",
  "session-of-the-old-computer",
  "webhook-token-value",
  "webhook-secret-value",
  "PRIVATE KEY MATERIAL",
];

/** The computer that is left behind: two projects, one chat without a project, and secrets. */
export const fillOldComputer = Effect.fn(function* (old: Computer) {
  const path = yield* Path.Path;
  const worktree = path.join(old.baseDir, "worktrees", "app", "feature");
  yield* old.start(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* addProject(app, "App", path.join(old.home, "code", "app"));
      yield* addProject(lost, "Lost", path.join(old.home, "code", "lost"));
      yield* addProject("project-scratch", "No project", path.join(old.baseDir, "scratch"));
      yield* addThread("thread-feature", app, {
        worktreePath: worktree,
        limitRecovery: { autoResume: true, snooze: true },
        pullRequests: [{ url: "https://example.com/1", watch: { since: AT } }],
      });
      yield* addThread("thread-subagent", app, { lineage: { relationshipToParent: "subagent" } });
      yield* addThread("thread-chat", "project-scratch", {
        worktreePath: path.join(old.baseDir, "scratch", "chat"),
      });
      yield* sql`INSERT INTO orchestration_v2_projection_provider_threads
        (provider_thread_id, thread_id, provider, status, updated_at, payload_json)
        VALUES ('native-1', 'thread-feature', 'codex', 'idle', ${AT},
          ${encodeJson({ nativeThreadRef: { nativeId: "session" }, nativeMetadata: { kept: 1 } })})`;
      yield* sql`INSERT INTO task_folders
        (root, real_root, project_id, project_root, anchor, project_path, project_is_worktree, repositories_json, created_at)
        VALUES (${worktree}, ${worktree}, ${app}, ${worktree}, ${worktree}, ${worktree}, 1,
          ${encodeJson([{ path: path.join(worktree, "nested") }])}, ${AT})`;
      yield* sql`INSERT INTO scheduled_tasks
        (task_id, title, prompt, enabled, schedule_json, project_id, workspace_strategy_json, model_selection_json,
          runtime_mode, interaction_mode, created_by, creation_source, created_at, updated_at, next_run_at,
          last_run_status, run_count, webhook_token, webhook_secret)
        VALUES ('task-1', 'Nightly', 'Check', 1, '{}', ${app}, ${encodeJson({ path: worktree })}, '{}',
          'full-access', 'default', 'user', 'web', ${AT}, ${AT}, ${AT}, 'never', 0,
          'webhook-token-value', 'webhook-secret-value')`;
      yield* addSession("session-of-the-old-computer");
      yield* addEvent(10, "thread-feature", "message.updated", { text: "superseded" });
      yield* addEvent(11, "thread-feature", "message.updated", { text: "prompt" });
      yield* addEvent(12, "thread-feature", "turn-item.updated", { promptSequence: 11 });
      yield* addEvent(40, "thread-chat", "message.updated", {});
      yield* sql`INSERT INTO orchestration_v2_projection_metadata VALUES ('thread-projections', 2, 40, ${AT})
        ON CONFLICT (projection_name) DO UPDATE SET last_sequence = 40`;
    }),
  );
  yield* old.write("environment-id", "environment-old\n");
  yield* old.write("attachments/picture.png", "picture");
  yield* old.write("attachments/unfinished.png.1.part", "half");
  yield* old.write("secrets/api-key", "a secret file");
  yield* old.write(
    "settings.json",
    encodeJson({
      workflowsEnabled: true,
      worktreesDirectory: "",
      // Only the server still reads this retired value.
      responseStreamingMode: "token",
      providerInstances: {
        codex_work: {
          driver: "codex",
          environment: [
            { name: "OPENAI_API_KEY", value: "sk-typed-into-settings", sensitive: true },
          ],
          config: {
            homePath: path.join(old.home, ".codex-work"),
            binaryPath: path.join(old.home, "bin", "codex"),
          },
        },
      },
    }),
  );
  yield* old.write(
    "ssh/workspace/catalog.json",
    encodeJson({ hosts: [], groups: [], keys: [] }).replace(
      '"keys":[]',
      '"keys":[],"note":"PRIVATE KEY MATERIAL"',
    ),
  );
});

/** The computer that receives the data, already in use. */
export const fillNewComputer = Effect.fn(function* (next: Computer) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.join(next.home, "code", "app"), { recursive: true });
  yield* next.start(
    Effect.gen(function* () {
      yield* addProject("project-own", "Own", path.join(next.home, "own"));
      yield* addThread("thread-own", "project-own", {});
      yield* addSession("session-of-the-new-computer");
      yield* addEvent(500, "thread-own", "message.updated", {});
    }),
  );
  yield* next.write("environment-id", "environment-new\n");
  yield* next.write("attachments/own.png", "own picture");
  yield* next.write(
    "settings.json",
    encodeJson({ worktreesDirectory: path.join(next.home, "trees") }),
  );
});

export const threads = (computer: Computer) =>
  Effect.map(
    computer.query<{ id: string }>(
      "SELECT thread_id AS id FROM orchestration_v2_projection_threads ORDER BY thread_id",
    ),
    (rows) => rows.map((row) => row.id),
  );

export const exportFrom = Effect.fn(function* (computer: Computer) {
  const path = yield* Path.Path;
  const file = path.join(computer.home, "export.sqlite.zst");
  yield* computer.on(exportData(file));
  return file;
});

/** An export that someone changed: its database, unpacked, after `statements`. */
export const craftExport = Effect.fn(function* (file: string, statements: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem;
  const crafted = `${file}.crafted`;
  yield* fs.writeFile(crafted, NodeZlib.zstdDecompressSync(yield* fs.readFile(file)));
  yield* Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.forEach(statements, (statement) => sql.unsafe(statement).unprepared, { discard: true }),
  ).pipe(Effect.provide(NodeSqliteClient.layer({ filename: crafted })));
  return crafted;
});

/** Everything up to the restart that an import ends with. */
const receive = Effect.fn(function* (
  computer: Computer,
  file: string,
  folders: Readonly<Record<ProjectId, string>> = {},
) {
  return yield* computer.on(
    Effect.gen(function* () {
      const staged = yield* stageImport(file);
      yield* applyImport(staged, yield* checkFolders(staged.review.projects, folders));
      yield* planSwap("import");
      return staged;
    }),
  );
});

export const importInto = (computer: Computer, file: string) =>
  receive(computer, file).pipe(Effect.andThen(computer.on(runPlannedSwap())));

export const switchBack = (computer: Computer) =>
  computer.on(planSwap("restore").pipe(Effect.andThen(runPlannedSwap())));

/** Both computers, with the old one's data ready to replace the new one's. */
export const moveData = Effect.fn(function* () {
  const path = yield* Path.Path;
  const [old, next] = yield* Effect.all([makeComputer("old"), makeComputer("new")]);
  yield* fillOldComputer(old);
  yield* fillNewComputer(next);
  const file = yield* exportFrom(old);
  const chosen = path.join(next.home, "elsewhere", "lost");
  return { old, next, chosen, staged: yield* receive(next, file, { [lost]: chosen }) };
});
