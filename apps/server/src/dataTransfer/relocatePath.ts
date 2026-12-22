import * as HostProcess from "@zerocode/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { resolveWorktreesDirectory } from "../worktreesDirectory.ts";
import type { ExportManifest } from "./exportFormat.ts";
import { readLiveSettings } from "./savedFiles.ts";

export interface FolderMove {
  readonly from: string;
  readonly to: string;
}

const isWindows = (platform: string) => platform === "win32";
const withoutTrailingSeparator = (folder: string) => folder.replace(/[\\/]+$/, "");

/** Equal for two spellings of one folder: Windows ignores letter case. */
export const folderIdentity = (folder: string, platform: string) =>
  isWindows(platform) ? folder.toLowerCase() : folder;

/** The last part of a folder path from a computer whose separators can differ from this one's. */
export const folderName = (folder: string, platform: string) =>
  withoutTrailingSeparator(folder)
    .split(isWindows(platform) ? /[\\/]/ : "/")
    .at(-1) ?? "";

/**
 * Rewrites a path from the computer an export came from: the longest folder that contains it is
 * replaced, and the rest gets this computer's separators. Any other text comes back unchanged.
 */
export const makeRelocatePath = (
  moves: ReadonlyArray<FolderMove>,
  sourcePlatform: string,
  platform: string,
) => {
  const fromWindows = isWindows(sourcePlatform);
  // Windows ignores letter case, and both separators name the same folder there.
  const comparable = (text: string) =>
    fromWindows ? text.replaceAll("/", "\\").toLowerCase() : text;
  const rules = moves
    .map(({ from, to }) => ({
      from: withoutTrailingSeparator(from),
      to: withoutTrailingSeparator(to),
    }))
    // A home at the root of a disk, as in some containers, would claim every path.
    .filter(({ from }) => from !== "" && !/^[A-Za-z]:$/.test(from))
    .toSorted((left, right) => right.from.length - left.from.length);
  return (text: string): string => {
    for (const { from, to } of rules) {
      const rest = text.slice(from.length);
      if (
        comparable(text.slice(0, from.length)) !== comparable(from) ||
        (rest !== "" && !rest.startsWith("/") && !(fromWindows && rest.startsWith("\\")))
      ) {
        continue;
      }
      const portable = fromWindows ? rest.replaceAll("\\", "/") : rest;
      return to + (isWindows(platform) ? portable.replaceAll("/", "\\") : portable);
    }
    return text;
  };
};

/** Folders every ZeroCode home has, from the computer an export came from to this one. */
export const homeFolderMoves = Effect.fn("DataTransfer.homeFolderMoves")(function* (
  manifest: ExportManifest,
) {
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const { worktreesDirectory } = yield* readLiveSettings;
  const defaultWorktrees = path.resolve(config.worktreesDir);
  const worktrees =
    resolveWorktreesDirectory(worktreesDirectory, defaultWorktrees, path, home) ?? defaultWorktrees;
  return [
    ...manifest.worktreesDirectories.map((from) => ({ from, to: worktrees })),
    { from: manifest.baseDirectory, to: path.resolve(config.baseDir) },
    { from: manifest.homeDirectory, to: home },
  ] satisfies ReadonlyArray<FolderMove>;
});

/** Chats without a project share one in a folder every ZeroCode home has, so nobody picks it. */
export const isScratchProjectFolder = (folder: string, manifest: ExportManifest) =>
  makeRelocatePath(
    [{ from: manifest.baseDirectory, to: "" }],
    manifest.platform,
    "linux",
  )(folder) === "/scratch";
