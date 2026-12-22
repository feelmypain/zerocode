import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@zerocode/shared/HostProcess";
import * as NodeSqliteClient from "@zerocode/shared/nodeSqliteClient";
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Terminal from "effect/Terminal";
import * as TestConsole from "effect/testing/TestConsole";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import { DATABASE_NAME, transferPaths } from "../dataTransfer/exportFormat.ts";
import { planSwap } from "../dataTransfer/swapData.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { runExport, runImport, runUndo } from "./dataTransfer.ts";
import { changeState } from "./runningServer.ts";

const AT = "2026-12-01T10:00:00.000Z";

const makeHome = Effect.fn(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "zerocode-cli-" }));
  const baseDir = path.join(home, ".zerocode");
  const stateDir = path.join(baseDir, "userdata");
  const dbPath = path.join(stateDir, DATABASE_NAME);
  return {
    home,
    dbPath,
    paths: transferPaths(path, stateDir),
    run: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provide(ServerConfig.layerTest(home, baseDir)),
        Effect.provideService(HostProcess.HomeDirectory, home),
      ),
    addProject: (title: string, folder: string) =>
      Effect.flatMap(
        SqlClient.SqlClient,
        (sql) => sql`INSERT INTO projection_projects
          (project_id, title, workspace_root, scripts_json, created_at, updated_at)
          VALUES (${title}, ${title}, ${folder}, '[]', ${AT}, ${AT})`,
      ).pipe(Effect.provide(Sqlite.layerFromPath(dbPath))),
    projects: Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql<{ title: string; folder: string }>`
        SELECT title, workspace_root AS folder FROM projection_projects ORDER BY title`,
    ).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true }))),
  };
});

/** Types `keys` into the questions, one key per read. */
const typing = (keys: ReadonlyArray<string>) => {
  const left = [...keys];
  return Terminal.make({
    columns: Effect.succeed(80),
    rows: Effect.succeed(24),
    size: Queue.unbounded<Terminal.Size, Cause.Done>(),
    readInput: Effect.gen(function* () {
      const input = yield* Queue.unbounded<Terminal.UserInput, Cause.Done>();
      for (const name of left.splice(0, left.indexOf("enter") + 1 || left.length)) {
        yield* Queue.offer(input, {
          input: name.length === 1 ? Option.some(name) : Option.none(),
          key: { name, ctrl: false, meta: false, shift: false },
        });
      }
      return input;
    }),
    readLine: Effect.succeed(""),
    display: () => Effect.void,
  });
};

const output = Effect.map(TestConsole.logLines, (lines) => lines.join("\n"));

it.layer(Layer.merge(NodeServices.layer, NodeCrypto.layer))("export and import commands", (it) => {
  it.effect("move data into an empty home, replace it, and switch back", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const [old, next] = yield* Effect.all([makeHome(), makeHome()]);
      const source = path.join(old.home, "app");
      yield* old.addProject("App", source);

      yield* old.run(runExport(Option.some(old.home)));
      const name = (yield* fs.readDirectory(old.home)).find((entry) => entry.endsWith(".zst"));
      const file = path.join(old.home, name ?? "");
      assert.include(yield* output, `Wrote ${file} (`);
      const again = yield* Effect.flip(old.run(runExport(Option.some(file))));
      assert.equal(again.message, `${file} already exists.`);

      const target = path.join(next.home, "code");
      yield* next.run(runImport(file, { [source]: target }, { yes: true }));
      assert.include(yield* output, "Imported 1 project and 0 threads.");
      assert.deepEqual(yield* next.projects, [{ title: "App", folder: target }]);
      const nothing = yield* Effect.flip(next.run(runUndo({ yes: true })));
      assert.equal(nothing.message, "There is no earlier data to go back to.");

      yield* next.addProject("Own", next.home);
      yield* next.run(runImport(file, {}, { yes: true }));
      assert.deepEqual(yield* next.projects, [
        { title: "App", folder: path.join(next.home, "app") },
      ]);
      yield* next.run(runUndo({ yes: true }));
      assert.deepEqual(yield* next.projects, [
        { title: "App", folder: target },
        { title: "Own", folder: next.home },
      ]);

      const lost = "It deletes the data kept from before";
      assert.notInclude(yield* output, lost);
      yield* next.run(runImport(file, {}, { yes: false, interactive: false }));
      assert.include(yield* output, lost);
    }),
  );

  it.effect("change nothing until someone agrees", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const [old, next] = yield* Effect.all([makeHome(), makeHome()]);
      yield* old.addProject("App", path.join(old.home, "app"));
      yield* next.addProject("Own", next.home);
      const file = path.join(old.home, "export");
      yield* old.run(runExport(Option.some(file)));
      const unchanged = Effect.gen(function* () {
        assert.deepEqual(yield* next.projects, [{ title: "Own", folder: next.home }]);
        assert.isFalse(yield* fs.exists(next.paths.incoming));
        assert.isFalse(yield* fs.exists(next.paths.plan));
      });

      yield* next.run(runImport(file, {}, { yes: false, interactive: false }));
      assert.include(yield* output, "run this again with --yes");
      yield* unchanged;

      const wrong = yield* Effect.flip(next.run(runImport(file, { "/typo": "/x" }, { yes: true })));
      assert.equal(wrong.message, "No project in this export used /typo.");
      yield* unchanged;

      const declined = typing(["enter", "n", "enter"]);
      yield* next
        .run(runImport(file, {}, { yes: false, interactive: true }))
        .pipe(Effect.provideService(Terminal.Terminal, declined));
      yield* unchanged;

      const agreed = typing(["2", "enter", "y", "enter"]);
      yield* next
        .run(runImport(file, {}, { yes: false, interactive: true }))
        .pipe(Effect.provideService(Terminal.Terminal, agreed));
      assert.deepEqual(yield* next.projects, [
        { title: "App", folder: path.join(next.home, "app2") },
      ]);
    }),
  );

  it.effect("let a change without a server go into the data a planned import brings", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { home, dbPath, paths, run, addProject, projects } = yield* makeHome();
      yield* addProject("Imported", home);
      yield* fs.makeDirectory(paths.incoming, { recursive: true });
      yield* fs.rename(dbPath, path.join(paths.incoming, DATABASE_NAME));
      yield* addProject("Replaced", home);
      yield* run(planSwap("import"));
      const added = path.join(home, "added");
      yield* run(
        changeState({
          scopes: [],
          viaServer: () => Effect.die("no server runs here"),
          locally: addProject("Added", added),
        }),
      ).pipe(Effect.provide(Layer.mock(EnvironmentAuth.EnvironmentAuth)({})));
      assert.isFalse(yield* fs.exists(paths.plan));
      assert.deepEqual(yield* projects, [
        { title: "Added", folder: added },
        { title: "Imported", folder: home },
      ]);
    }),
  );
});
