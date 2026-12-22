// @effect-diagnostics nodeBuiltinImport:off -- Tests edit an export's raw bytes.
import * as NodeZlib from "node:zlib";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { ProjectId } from "@zerocode/contracts";
import * as HostProcess from "@zerocode/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { checkFolders } from "./applyImport.ts";
import {
  addProject,
  addSession,
  app,
  type Computer,
  craftExport,
  exportFrom,
  fillOldComputer,
  importInto,
  lost,
  makeComputer,
  moveData,
  SECRETS,
  switchBack,
  threads,
} from "./dataTransfer.testkit.ts";
import { exportData } from "./exportData.ts";
import { DATABASE_NAME } from "./exportFormat.ts";
import { COMPUTER_TABLES, EXPORTED_TABLES } from "./exportTables.ts";
import { stageImport } from "./stageImport.ts";
import { dataJustArrived, readReplacedData, runPlannedSwap } from "./swapData.ts";

const sessions = (computer: Computer) =>
  computer.query<{ session_id: string }>("SELECT session_id FROM auth_sessions");
const eventHead = (computer: Computer) =>
  Effect.map(
    computer.query<{ seq: number }>(
      "SELECT seq FROM sqlite_sequence WHERE name = 'orchestration_events'",
    ),
    (rows) => rows[0]?.seq ?? 0,
  );

it.layer(NodeServices.layer)("data transfer", (it) => {
  it.effect("decides about every table of a new database", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer("tables");
      yield* computer.start(Effect.void);
      const tables = yield* computer.query<{ name: string }>(
        `SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND name NOT LIKE 'sqlite_%'`,
      );
      assert.deepEqual(
        tables.map((table) => table.name).toSorted(),
        Object.keys(EXPORTED_TABLES).toSorted(),
      );
      for (const { table, replace } of COMPUTER_TABLES) {
        assert.equal(EXPORTED_TABLES[table], replace ? "skip" : "copy", table);
      }
    }),
  );

  it.effect("leaves every secret on the old computer", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const old = yield* makeComputer("old");
      yield* fillOldComputer(old);
      const file = yield* exportFrom(old);
      const unpacked = NodeZlib.zstdDecompressSync(yield* fs.readFile(file));
      for (const secret of [...SECRETS, "a secret file"]) {
        assert.equal(unpacked.indexOf(secret), -1, secret);
      }
      assert.notEqual(unpacked.indexOf("picture"), -1);
      assert.equal(unpacked.indexOf("half"), -1, "an unfinished upload stays behind");
      assert.deepEqual(yield* fs.readDirectory(old.paths.root), [], "no working copy is left");

      yield* old.write("settings.json", `{"usageHistoryRetentionDays":"soon"}`);
      const refused = yield* Effect.flip(old.on(exportData(`${file}.2`)));
      assert.include(refused.message, "settings.json", "not left out without a word");
    }),
  );

  it.effect("moves threads and settings to another computer, and back", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { old, next, staged, chosen } = yield* moveData();
      const worktree = path.join(next.home, "trees", "app", "feature");

      assert.deepEqual(staged.review.projects, [
        {
          projectId: app,
          title: "App",
          threadCount: 1,
          sourceFolder: path.join(old.home, "code", "app"),
          folder: path.join(next.home, "code", "app"),
          folderFound: true,
        },
        {
          projectId: lost,
          title: "Lost",
          threadCount: 0,
          sourceFolder: path.join(old.home, "code", "lost"),
          folder: path.join(next.home, "code", "lost"),
          folderFound: false,
        },
      ]);
      assert.equal(staged.review.threadCount, 2);
      assert.deepEqual(yield* threads(next), ["thread-own"], "nothing changes before the restart");

      yield* next.on(runPlannedSwap());
      assert.isTrue(yield* next.on(dataJustArrived));
      yield* next.start(Effect.void);

      assert.deepEqual(yield* threads(next), ["thread-chat", "thread-feature", "thread-subagent"]);
      assert.deepEqual(
        yield* next.query("SELECT workspace_root AS root FROM projection_projects ORDER BY title"),
        [
          { root: path.join(next.home, "code", "app") },
          { root: chosen },
          { root: path.join(next.baseDir, "scratch") },
        ],
      );
      const [feature] = yield* next.query<{ payload: string }>(
        "SELECT payload_json AS payload FROM orchestration_v2_projection_threads WHERE thread_id = 'thread-feature'",
      );
      assert.deepEqual(JSON.parse(feature?.payload ?? ""), {
        worktreePath: worktree,
        limitRecovery: { autoResume: false, snooze: false },
        pullRequests: [{ url: "https://example.com/1" }],
      });
      assert.isTrue(yield* fs.exists(path.join(next.baseDir, "scratch", "chat")));
      assert.deepEqual(yield* next.query("SELECT root, repositories_json FROM task_folders"), [
        {
          root: worktree,
          repositories_json: JSON.stringify([{ path: path.join(worktree, "nested") }]),
        },
      ]);
      const [native] = yield* next.query<{ payload: string }>(
        "SELECT payload_json AS payload FROM orchestration_v2_projection_provider_threads",
      );
      assert.deepEqual(JSON.parse(native?.payload ?? "").nativeMetadata, {
        kept: 1,
        workspaceRelocated: true,
      });
      assert.deepEqual(
        yield* next.query(
          "SELECT enabled, next_run_at, webhook_token, webhook_secret, workspace_strategy_json FROM scheduled_tasks",
        ),
        [
          {
            enabled: 0,
            next_run_at: null,
            webhook_token: null,
            webhook_secret: null,
            workspace_strategy_json: JSON.stringify({ path: worktree }),
          },
        ],
      );
      assert.deepEqual(yield* sessions(next), [{ session_id: "session-of-the-new-computer" }]);

      // Only events that history still needs, numbered above all that this computer's clients saw.
      const events = yield* next.query<{ sequence: number; prompt: number | null }>(
        "SELECT sequence, json_extract(payload_json, '$.promptSequence') AS prompt FROM orchestration_events ORDER BY sequence",
      );
      assert.deepEqual(events, [
        { sequence: 501, prompt: null },
        { sequence: 502, prompt: 501 },
        { sequence: 503, prompt: null },
      ]);
      assert.equal(yield* eventHead(next), 504);
      assert.deepEqual(
        yield* next.query(
          "SELECT projection_name AS name, last_sequence AS sequence FROM orchestration_v2_projection_metadata ORDER BY name",
        ),
        [
          { name: "event-log-pruned-through", sequence: 504 },
          { name: "thread-projections", sequence: 503 },
        ],
      );
      assert.deepEqual(yield* next.query("PRAGMA auto_vacuum"), [{ auto_vacuum: 2 }]);
      assert.deepEqual(yield* next.query("PRAGMA application_id"), [{ application_id: 0 }]);
      assert.deepEqual(yield* next.query("PRAGMA integrity_check"), [{ integrity_check: "ok" }]);

      assert.equal(yield* next.read("attachments/picture.png"), "picture");
      assert.isFalse(yield* fs.exists(path.join(next.stateDir, "attachments", "own.png")));
      assert.equal(yield* next.read("environment-id"), "environment-new\n");
      // Without the defaults, which this computer's organization can set.
      assert.deepEqual(JSON.parse(yield* next.read("settings.json")), {
        worktreesDirectory: path.join(next.home, "trees"),
        workflowsEnabled: false,
        providerInstances: {
          codex_work: {
            driver: "codex",
            environment: [{ name: "OPENAI_API_KEY", value: "", sensitive: true }],
            config: { homePath: path.join(next.home, ".codex-work") },
          },
        },
      });
      assert.deepEqual((yield* fs.readDirectory(next.paths.root)).toSorted(), [
        "first-start",
        "previous",
        "replaced-at",
      ]);

      // A sign-in from after the import stays, and so do the numbers its client has seen.
      yield* next.start(addSession("session-after-the-import"));
      yield* switchBack(next);
      yield* next.start(Effect.void);
      assert.deepEqual(yield* threads(next), ["thread-own"]);
      assert.equal(yield* next.read("attachments/own.png"), "own picture");
      assert.isFalse(yield* fs.exists(path.join(next.stateDir, "attachments", "picture.png")));
      assert.isFalse(yield* fs.exists(path.join(next.stateDir, "ssh/workspace/catalog.json")));
      assert.deepEqual(yield* sessions(next), [
        { session_id: "session-after-the-import" },
        { session_id: "session-of-the-new-computer" },
      ]);
      assert.isAbove(yield* eventHead(next), 504);
      assert.isNotNull(yield* next.on(readReplacedData), "the import can be brought back too");
    }),
  );

  it.effect("continues native sessions when the data returns to the same computer", () =>
    Effect.gen(function* () {
      const old = yield* makeComputer("same");
      yield* fillOldComputer(old);
      yield* importInto(old, yield* exportFrom(old));
      const [native] = yield* old.query<{ payload: string }>(
        "SELECT payload_json AS payload FROM orchestration_v2_projection_provider_threads",
      );
      assert.deepEqual(JSON.parse(native?.payload ?? "").nativeMetadata, { kept: 1 });
    }),
  );

  it.effect("refuses folders that cannot work", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const computer = yield* makeComputer("folders");
      const project = (projectId: ProjectId, title: string) => ({
        projectId,
        title,
        threadCount: 0,
        sourceFolder: `/old/${title}`,
        folder: path.join(computer.home, title),
        folderFound: false,
      });
      const projects = [project(app, "App"), project(lost, "Lost")];
      const reason = (folders: Record<ProjectId, string>) =>
        computer.on(checkFolders(projects, folders)).pipe(
          Effect.flip,
          Effect.map((error) => error.reason),
        );
      assert.equal(
        yield* reason({ [app]: "code/app" }),
        'Enter the full path of the folder for "App".',
      );
      assert.equal(
        yield* reason({ [lost]: path.join(computer.home, "App") }),
        '"App" and "Lost" cannot use the same folder.',
      );
      assert.equal(
        yield* reason({ [app]: path.join(computer.baseDir, "scratch") }),
        '"No project" and "App" cannot use the same folder.',
      );
      assert.deepEqual(yield* computer.on(checkFolders(projects, { [app]: "~/moved" })), [
        { from: "/old/App", to: path.join(computer.home, "moved") },
        { from: "/old/Lost", to: path.join(computer.home, "Lost") },
      ]);
    }),
  );

  it.effect("suggests a folder of its own for each project with the same name", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const [old, next] = yield* Effect.all([makeComputer("old"), makeComputer("new")]);
      const windows = (yield* HostProcess.Platform) === "win32";
      yield* old.start(
        Effect.gen(function* () {
          yield* addProject("project-1", "One", windows ? "/srv/app" : "D:\\app");
          yield* addProject("project-2", "Two", windows ? "/mnt/app" : "E:\\app");
        }),
      );
      const file = yield* exportFrom(old).pipe(
        Effect.provideService(HostProcess.Platform, windows ? "linux" : "win32"),
      );
      const { review } = yield* next.on(stageImport(file));
      assert.deepEqual(
        review.projects.map((project) => project.folder),
        [path.join(next.home, "app"), path.join(next.home, "app-2")],
      );
    }),
  );

  it.effect("explains why a file cannot be imported, and leaves nothing behind", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const [old, next] = yield* Effect.all([makeComputer("old"), makeComputer("new")]);
      yield* fillOldComputer(old);
      const file = yield* exportFrom(old);
      const good = yield* fs.readFile(file);
      const plain = NodeZlib.zstdDecompressSync(good);
      const edited = (change: (bytes: Buffer) => void) => {
        const copy = Buffer.from(plain);
        change(copy);
        return copy;
      };
      const crafted = (...statements: ReadonlyArray<string>) =>
        Effect.flatMap(craftExport(file, statements), fs.readFile);
      const flipped = Uint8Array.from(good);
      const middle = Math.floor(flipped.length / 2);
      flipped[middle] = (flipped[middle] ?? 0) ^ 0xff;
      const notAnExport = "This file is not a ZeroCode export.";
      const damaged = "This export is damaged or incomplete. Copy or download it again.";
      const newer =
        "This export comes from a newer version of ZeroCode. Update ZeroCode here first.";
      const cases: ReadonlyArray<readonly [string, Uint8Array, string]> = [
        ["empty", new Uint8Array(), notAnExport],
        ["text", new TextEncoder().encode("hello ".repeat(100)), notAnExport],
        ["another database", edited((bytes) => bytes.writeUInt32BE(7, 68)), notAnExport],
        ["cut off", good.slice(0, good.length - 2000), damaged],
        ["flipped bit", flipped, "The file could not be unpacked."],
        ["newer format", edited((bytes) => bytes.writeUInt32BE(99, 60)), newer],
        [
          "newer database",
          yield* crafted("INSERT INTO effect_sql_migrations VALUES (99999, '', 'Future')"),
          newer,
        ],
        [
          "settings of a newer version",
          yield* crafted(
            `UPDATE sqlar SET data = CAST('{"usageHistoryRetentionDays":"soon"}' AS BLOB) WHERE name = 'settings.json'`,
          ),
          newer,
        ],
        [
          "files that are larger than the database",
          yield* crafted(
            "DROP TABLE sqlar",
            "CREATE TABLE sqlar (name TEXT PRIMARY KEY, data BLOB AS (zeroblob(1000000000)))",
          ),
          notAnExport,
        ],
        [
          "a computed column",
          yield* crafted(
            "ALTER TABLE auth_sessions DROP COLUMN method",
            "ALTER TABLE auth_sessions ADD COLUMN method TEXT AS ('any')",
          ),
          damaged,
        ],
      ];
      for (const [name, bytes, reason] of cases) {
        const target = path.join(next.home, "import");
        yield* fs.writeFile(target, bytes);
        const error = yield* Effect.flip(next.on(stageImport(target)));
        assert.include(error.message, reason, name);
        assert.isFalse(yield* fs.exists(next.paths.incoming), name);
      }
    }),
  );

  it.effect("only unpacks files an export can hold", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const [old, next] = yield* Effect.all([makeComputer("old"), makeComputer("new")]);
      yield* fillOldComputer(old);
      const crafted = yield* craftExport(
        yield* exportFrom(old),
        [
          "secrets/api-key",
          "environment-id",
          "attachments/../../escaped",
          "attachments/..",
          "attachments//escaped",
          "attachments/a\\..\\..\\..\\escaped",
          "/escaped",
        ].map((name) => `INSERT INTO sqlar VALUES ('${name}', 0, 0, 7, CAST('escaped' AS BLOB))`),
      );
      yield* next.on(stageImport(crafted));
      const unpacked = yield* fs.readDirectory(next.paths.incoming, { recursive: true });
      assert.deepEqual(unpacked.map((name) => name.replaceAll("\\", "/")).toSorted(), [
        "attachments",
        "attachments/picture.png",
        "settings.json",
        "ssh",
        "ssh/workspace",
        "ssh/workspace/catalog.json",
        DATABASE_NAME,
      ]);
      const everything = yield* fs.readDirectory(next.home, { recursive: true });
      assert.deepEqual(
        everything.filter((name) => name.includes("escaped")),
        [],
      );
    }),
  );
});
