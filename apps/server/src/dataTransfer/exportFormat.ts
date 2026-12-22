import { DataTransferError } from "@zerocode/contracts";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import type * as ServerConfig from "../config.ts";

/*
 * An export is one zstd-compressed SQLite file: a complete ZeroCode database, plus every other
 * file in a table with SQLite's own archive layout (`sqlite3 file -A` lists it). The header's
 * application id and user version identify it before anything else is read.
 */
export const EXPORT_APPLICATION_ID = 0x5a434445;
/** Raise this when an older server could no longer read a new file. */
export const EXPORT_FORMAT_VERSION = 1;
export const EXPORT_FILE_SUFFIX = ".sqlite.zst";

export const DATABASE_NAME = "statev2.sqlite";
export const SETTINGS_NAME = "settings.json";
export const MANIFEST_NAME = "manifest.json";
/** The layout of `sqlite3 -A`. An import takes no other: a computed column could fill the disk. */
export const FILES_TABLE_SQL =
  "CREATE TABLE sqlar (name TEXT PRIMARY KEY, mode INT, mtime INT, sz INT, data BLOB)";
/** Saved SSH hosts of the server, and of the desktop app beside it. */
export const SSH_CATALOG_NAMES = [
  "ssh/workspace/catalog.json",
  "desktop-ssh/workspace/catalog.json",
] as const;

export const ExportManifest = Schema.Struct({
  exportedAt: Schema.String,
  appVersion: Schema.String,
  label: Schema.String,
  environmentId: Schema.String,
  platform: Schema.String,
  homeDirectory: Schema.String,
  baseDirectory: Schema.String,
  worktreesDirectories: Schema.Array(Schema.String),
});
export type ExportManifest = typeof ExportManifest.Type;
export const ExportManifestJson = Schema.fromJsonString(ExportManifest);

export const notAnExport = () =>
  new DataTransferError({ reason: "This file is not a ZeroCode export." });
export const damagedExport = () =>
  new DataTransferError({
    reason: "This export is damaged or incomplete. Copy or download it again.",
  });
export const newerExport = () =>
  new DataTransferError({
    reason: "This export comes from a newer version of ZeroCode. Update ZeroCode here first.",
  });

type TransferredPaths = Pick<
  ServerConfig.ServerDerivedPaths,
  | "attachmentsDir"
  | "dbPath"
  | "environmentThemesDir"
  | "keybindingsConfigPath"
  | "settingsPath"
  | "stateDir"
  | "workflowsDir"
>;

/**
 * What an export holds besides the database, by its name in the file. Sign-ins, API keys and SSH
 * private keys stay behind, and so does everything the server rebuilds by itself.
 */
export const transferredFiles = (path: Path.Path, config: TransferredPaths) => {
  const inState = (name: string) => ({ name, path: path.join(config.stateDir, name) });
  return [
    { name: "attachments", path: config.attachmentsDir },
    { name: SETTINGS_NAME, path: config.settingsPath },
    { name: "keybindings.json", path: config.keybindingsConfigPath },
    inState("keybindings-migrations"),
    { name: "themes", path: config.environmentThemesDir },
    { name: "workflows", path: config.workflowsDir },
    // The desktop app keeps its preferences beside the server's data.
    inState("client-settings.json"),
    ...SSH_CATALOG_NAMES.map(inState),
  ];
};

export const transferPaths = (path: Path.Path, stateDir: string) => {
  const root = path.join(stateDir, "transfer");
  return {
    root,
    exports: path.join(root, "export"),
    upload: path.join(root, "upload"),
    /** An unpacked import, ready to replace the live data. */
    incoming: path.join(root, "incoming"),
    /** Live data on its way out while a swap runs; it becomes `previous`. */
    outgoing: path.join(root, "outgoing"),
    previous: path.join(root, "previous"),
    plan: path.join(root, "swap.json"),
    failure: path.join(root, "failed"),
    /** Present until the first start on other data has stopped everything it held. */
    firstStart: path.join(root, "first-start"),
    /** When other data last took its place here; clients compare it. */
    replacedAt: path.join(root, "replaced-at"),
  };
};
