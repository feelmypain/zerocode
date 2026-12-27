import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { installConptyAddon } from "./conpty-addon.ts";

it.layer(NodeServices.layer)("installConptyAddon", (it) => {
  it.effect("replaces node-pty's prebuild without changing the store file it is linked to", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "zerocode-conpty-addon-" });
      const built = path.join(root, "repo/native/conpty/target/aarch64-pc-windows-msvc/release");
      const nodeModulesDir = path.join(root, "stage/node_modules");
      const prebuilds = path.join(nodeModulesDir, "node-pty/prebuilds/win32-arm64");
      yield* fs.makeDirectory(built, { recursive: true });
      yield* fs.makeDirectory(prebuilds, { recursive: true });
      yield* fs.writeFileString(path.join(built, "zerocode_conpty.dll"), "corrected");
      yield* fs.writeFileString(path.join(root, "store.node"), "upstream");
      yield* fs.link(path.join(root, "store.node"), path.join(prebuilds, "conpty.node"));

      yield* installConptyAddon({
        repoRoot: path.join(root, "repo"),
        nodeModulesDir,
        arch: "arm64",
      });

      expect(yield* fs.readFileString(path.join(prebuilds, "conpty.node"))).toBe("corrected");
      expect(yield* fs.readFileString(path.join(root, "store.node"))).toBe("upstream");
    }),
  );

  it.effect("fails instead of shipping node-pty's prebuild when the addon was not built", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "zerocode-conpty-addon-" });
      const error = yield* installConptyAddon({
        repoRoot: root,
        nodeModulesDir: root,
        arch: "x64",
      }).pipe(Effect.flip);
      expect(error).toMatchObject({ _tag: "ConptyAddonMissingError" });
    }),
  );
});
