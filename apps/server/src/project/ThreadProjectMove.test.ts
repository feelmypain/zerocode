import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { relocateDirectoryContents } from "./ThreadProjectMove.ts";

const layer = NodeServices.layer;

it.layer(layer)("relocateDirectoryContents", (it) => {
  it.effect(
    "moves nested files, merges folders, and disambiguates collisions without overwriting",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "zerocode-relocate-" });
        const sourceDir = path.join(root, "scratch-thread");
        const targetDir = path.join(root, "project-root");

        yield* fileSystem.makeDirectory(path.join(sourceDir, "nested", "deep"), {
          recursive: true,
        });
        yield* fileSystem.makeDirectory(path.join(targetDir, "nested"), { recursive: true });

        yield* fileSystem.writeFileString(path.join(sourceDir, "notes.md"), "scratch notes");
        yield* fileSystem.writeFileString(path.join(sourceDir, "README.md"), "new readme");
        yield* fileSystem.writeFileString(
          path.join(sourceDir, "nested", "spec.txt"),
          "scratch spec",
        );
        yield* fileSystem.writeFileString(
          path.join(sourceDir, "nested", "deep", "item.json"),
          "{}",
        );

        yield* fileSystem.writeFileString(path.join(targetDir, "README.md"), "existing readme");
        yield* fileSystem.writeFileString(path.join(targetDir, "README (moved).md"), "prior moved");
        yield* fileSystem.writeFileString(
          path.join(targetDir, "nested", "spec.txt"),
          "existing spec",
        );

        const count = yield* relocateDirectoryContents({
          fileSystem,
          path,
          sourceDir,
          targetDir,
          mode: "move",
        });

        assert.equal(count, 4);
        assert.isTrue(Option.isNone(yield* fileSystem.stat(sourceDir).pipe(Effect.option)));
        assert.equal(
          yield* fileSystem.readFileString(path.join(targetDir, "notes.md")),
          "scratch notes",
        );
        assert.equal(
          yield* fileSystem.readFileString(path.join(targetDir, "README.md")),
          "existing readme",
        );
        assert.equal(
          yield* fileSystem.readFileString(path.join(targetDir, "README (moved).md")),
          "prior moved",
        );
        assert.equal(
          yield* fileSystem.readFileString(path.join(targetDir, "README (moved 2).md")),
          "new readme",
        );
        assert.equal(
          yield* fileSystem.readFileString(path.join(targetDir, "nested", "spec.txt")),
          "existing spec",
        );
        assert.equal(
          yield* fileSystem.readFileString(path.join(targetDir, "nested", "spec (moved).txt")),
          "scratch spec",
        );
        assert.equal(
          yield* fileSystem.readFileString(path.join(targetDir, "nested", "deep", "item.json")),
          "{}",
        );
      }).pipe(Effect.scoped),
  );

  it.effect("copies files and preserves the source folder in copy mode", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "zerocode-relocate-copy-" });
      const sourceDir = path.join(root, "shared-scratch");
      const targetDir = path.join(root, "project-root");

      yield* fileSystem.makeDirectory(sourceDir, { recursive: true });
      yield* fileSystem.makeDirectory(targetDir, { recursive: true });
      yield* fileSystem.writeFileString(path.join(sourceDir, "draft.txt"), "shared draft");
      yield* fileSystem.writeFileString(path.join(targetDir, "draft.txt"), "target draft");

      const count = yield* relocateDirectoryContents({
        fileSystem,
        path,
        sourceDir,
        targetDir,
        mode: "copy",
      });

      assert.equal(count, 1);
      assert.equal(
        yield* fileSystem.readFileString(path.join(sourceDir, "draft.txt")),
        "shared draft",
      );
      assert.equal(
        yield* fileSystem.readFileString(path.join(targetDir, "draft.txt")),
        "target draft",
      );
      assert.equal(
        yield* fileSystem.readFileString(path.join(targetDir, "draft (moved).txt")),
        "shared draft",
      );
    }).pipe(Effect.scoped),
  );
});
