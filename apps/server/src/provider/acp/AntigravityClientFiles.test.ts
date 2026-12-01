// @effect-diagnostics nodeBuiltinImport:off - Windows junction creation in test fixture
import * as NodeFS from "node:fs";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { isInsideRoot, readAntigravityClientTextFile } from "./AntigravityClientFiles.ts";

it.layer(NodeServices.layer)("AntigravityClientFiles", (it) => {
  it.effect("allows ..foo filenames inside a root and rejects parent escapes", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const root = path.resolve("workspace-root");
      expect(isInsideRoot(path, root, path.join(root, "..foo"))).toBe(true);
      expect(isInsideRoot(path, root, path.join(root, "sub", "..bar.ts"))).toBe(true);
      expect(isInsideRoot(path, root, path.dirname(root))).toBe(false);
      expect(isInsideRoot(path, root, path.join(path.dirname(root), "other.txt"))).toBe(false);
    }),
  );

  it.effect("resolves relative paths against the thread cwd instead of server process.cwd()", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspace = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "zerocode-agy-client-cwd-",
      });
      yield* fileSystem.writeFileString(path.join(workspace, "note.txt"), "from-thread-cwd");
      yield* fileSystem.writeFileString(path.join(workspace, "..hidden-file"), "dotdot-prefix");

      const readRelative = yield* readAntigravityClientTextFile({
        fileSystem,
        path,
        cwd: workspace,
        allowedRoots: [workspace],
        request: { sessionId: "session-1", path: "note.txt" },
      });
      expect(readRelative).toEqual({ content: "from-thread-cwd" });

      const readDotDotPrefix = yield* readAntigravityClientTextFile({
        fileSystem,
        path,
        cwd: workspace,
        allowedRoots: [workspace],
        request: { sessionId: "session-1", path: "..hidden-file" },
      });
      expect(readDotDotPrefix).toEqual({ content: "dotdot-prefix" });

      const missingCwdError = yield* readAntigravityClientTextFile({
        fileSystem,
        path,
        cwd: null,
        allowedRoots: [workspace],
        request: { sessionId: "session-1", path: "note.txt" },
      }).pipe(Effect.flip);
      expect(missingCwdError._tag).toBe("AcpRequestError");
    }),
  );

  it.effect("rejects parent traversal and symlinks escaping allowed roots", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspace = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "zerocode-agy-client-ws-",
      });
      const outside = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "zerocode-agy-client-outside-",
      });
      yield* fileSystem.writeFileString(path.join(outside, "secret.txt"), "top-secret");

      const traversalError = yield* readAntigravityClientTextFile({
        fileSystem,
        path,
        cwd: workspace,
        allowedRoots: [workspace],
        request: {
          sessionId: "session-1",
          path: path.relative(workspace, path.join(outside, "secret.txt")),
        },
      }).pipe(Effect.flip);
      expect(traversalError._tag).toBe("AcpRequestError");

      const linkDir = path.join(workspace, "escaped");
      NodeFS.symlinkSync(outside, linkDir, path.sep === "\\" ? "junction" : "dir");
      const linkError = yield* readAntigravityClientTextFile({
        fileSystem,
        path,
        cwd: workspace,
        allowedRoots: [workspace],
        request: { sessionId: "session-1", path: path.join("escaped", "secret.txt") },
      }).pipe(Effect.flip);
      expect(linkError._tag).toBe("AcpRequestError");
    }),
  );
});
