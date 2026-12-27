import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

export class ConptyAddonMissingError extends Schema.TaggedError<ConptyAddonMissingError>()(
  "ConptyAddonMissingError",
  { addonPath: Schema.String },
) {
  override get message(): string {
    return `The Windows terminal addon is missing at ${this.addonPath}. Build native/conpty for this target first (\`cargo build\` on Windows, \`cargo xwin build\` elsewhere).`;
  }
}

/**
 * Puts native/conpty's build in place of node-pty's own prebuild, which leaves a console host
 * running for every shell that exits by itself.
 */
export const installConptyAddon = Effect.fn("installConptyAddon")(function* (input: {
  readonly repoRoot: string;
  readonly nodeModulesDir: string;
  readonly arch: "arm64" | "x64";
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const rustTarget = `${input.arch === "arm64" ? "aarch64" : "x86_64"}-pc-windows-msvc`;
  const addonPath = path.join(
    input.repoRoot,
    "native/conpty/target",
    rustTarget,
    "release/zerocode_conpty.dll",
  );
  if (!(yield* fs.exists(addonPath))) return yield* new ConptyAddonMissingError({ addonPath });
  const prebuild = path.join(
    input.nodeModulesDir,
    `node-pty/prebuilds/win32-${input.arch}/conpty.node`,
  );
  // pnpm can hard-link package files from its store; overwriting in place would change the store's copy.
  yield* fs.remove(prebuild, { force: true });
  yield* fs.copyFile(addonPath, prebuild);
});
