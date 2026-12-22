import {
  type DataImportReview,
  DataTransferError,
  type ProjectId,
  type ServerSettings,
} from "@zerocode/contracts";
import { expandHomePath } from "@zerocode/provider-core/server/pathExpansion";
import { writeFileStringAtomically } from "@zerocode/shared/atomicWrite";
import * as HostProcess from "@zerocode/shared/HostProcess";
import * as NodeSqliteClient from "@zerocode/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Struct from "effect/Struct";
import * as SqlClient from "effect/sql/SqlClient";

import { secretFileName } from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { scratchFolderRoot } from "../project/ManagedProjectFolders.ts";
import { encodeSettingsFile } from "../serverSettings.ts";
import { mapSettingsSecrets, withoutRedirectedSecrets } from "../settingsSecrets.ts";
import { DATABASE_NAME, SETTINGS_NAME, SSH_CATALOG_NAMES, transferPaths } from "./exportFormat.ts";
import {
  folderIdentity,
  type FolderMove,
  homeFolderMoves,
  makeRelocatePath,
} from "./relocatePath.ts";
import {
  encodeSshHosts,
  readEnvironmentId,
  readLiveSettings,
  readSettingsFile,
  readSshHosts,
} from "./savedFiles.ts";
import type { StagedImport } from "./stageImport.ts";

type Relocate = (text: string) => string;

/** Where the database names one folder: a column, or a field of a JSON column. */
const FOLDER_FIELDS = [
  { table: "projection_projects", column: "workspace_root" },
  { table: "projection_threads", column: "worktree_path" },
  {
    table: "orchestration_v2_projection_threads",
    column: "payload_json",
    field: "$.worktreePath",
  },
  {
    table: "orchestration_v2_projection_runs",
    column: "payload_json",
    field: "$.workspacePreparation.worktreePath",
  },
  {
    table: "orchestration_v2_projection_provider_sessions",
    column: "payload_json",
    field: "$.cwd",
  },
  {
    table: "orchestration_v2_projection_provider_threads",
    column: "payload_json",
    field: "$.nativeMetadata.cursorStoreCwd",
  },
  {
    table: "orchestration_v2_projection_checkpoint_scopes",
    column: "payload_json",
    field: "$.cwd",
  },
  {
    table: "orchestration_v2_projection_checkpoint_scopes",
    column: "payload_json",
    field: "$.repositoryPath",
  },
  { table: "task_folders", column: "root" },
  { table: "task_folders", column: "real_root" },
  { table: "task_folders", column: "project_root" },
  { table: "task_folders", column: "anchor" },
  { table: "task_folders", column: "project_path" },
] as const;

/** Small JSON columns that name folders in lists. */
const FOLDER_LISTS = [
  { table: "projection_projects", column: "tracked_folders_json" },
  { table: "scheduled_tasks", column: "workspace_strategy_json" },
  { table: "task_folders", column: "repositories_json" },
] as const;

/** Settings that describe this computer rather than the person using it. */
const COMPUTER_SETTINGS = [
  "worktreesDirectory",
  "previousWorktreesDirectories",
  "addProjectBaseDirectory",
  "environmentIcon",
  "requireConnectDeviceApproval",
  "enablePreviewTunnel",
  "guestSharingEnabled",
  "linkedEnvironmentsEnabled",
] as const satisfies ReadonlyArray<keyof ServerSettings>;

/**
 * Where each project moves, from the folders the user confirmed. A folder may be missing: its
 * thread says so when it is used. Fails with the first folder that cannot work.
 */
export const checkFolders = Effect.fn("DataTransfer.checkFolders")(function* (
  projects: DataImportReview["projects"],
  folders: Readonly<Record<ProjectId, string>>,
) {
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const platform = yield* HostProcess.Platform;
  const identity = (folder: string) => folderIdentity(folder, platform);
  const owners = new Map([[identity(scratchFolderRoot(config.baseDir, path)), "No project"]]);
  const moves: Array<FolderMove> = [];
  for (const project of projects) {
    const chosen = expandHomePath((folders[project.projectId] ?? project.folder).trim(), home);
    if (!path.isAbsolute(chosen)) {
      return yield* new DataTransferError({
        reason: `Enter the full path of the folder for "${project.title}".`,
      });
    }
    const folder = path.resolve(chosen);
    const owner = owners.get(identity(folder));
    if (owner !== undefined) {
      return yield* new DataTransferError({
        reason: `"${owner}" and "${project.title}" cannot use the same folder.`,
      });
    }
    owners.set(identity(folder), project.title);
    moves.push({ from: project.sourceFolder, to: folder });
  }
  return moves;
});

const relocateTexts = (value: unknown, relocate: Relocate): unknown => {
  if (typeof value === "string") return relocate(value);
  if (Array.isArray(value)) return value.map((item) => relocateTexts(item, relocate));
  if (!Predicate.isObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, relocateTexts(item, relocate)]),
  );
};

const relocateJson = (json: string, relocate: Relocate) =>
  JSON.stringify(relocateTexts(JSON.parse(json), relocate));

const relocateDatabase = Effect.fn("DataTransfer.relocateDatabase")(function* (
  relocate: Relocate,
  sessionsMoved: boolean,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TEMP TABLE moved_folders (source TEXT PRIMARY KEY, target TEXT NOT NULL)`;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      for (const place of FOLDER_FIELDS) {
        const column = sql(place.column);
        const value = "field" in place ? sql`json_extract(${column}, ${place.field})` : column;
        const rows = yield* sql<{ readonly source: string }>`
          SELECT DISTINCT ${value} AS source FROM ${sql(place.table)}
          WHERE typeof(${value}) = 'text'`;
        const moved = rows
          .map(({ source }) => [source, relocate(source)] as const)
          .filter(([source, target]) => source !== target);
        if (moved.length === 0) continue;
        for (const [source, target] of moved) {
          yield* sql`INSERT OR IGNORE INTO moved_folders VALUES (${source}, ${target})`;
        }
        const target = sql`(SELECT target FROM moved_folders WHERE source = ${value})`;
        // Two old folders can end up as one here; the second then keeps its old path.
        yield* sql`
          UPDATE OR IGNORE ${sql(place.table)}
          SET ${column} = ${
            "field" in place ? sql`json_set(${column}, ${place.field}, ${target})` : target
          }
          WHERE ${value} IN (SELECT source FROM moved_folders)`;
      }
      for (const { table, column } of FOLDER_LISTS) {
        const rows = yield* sql<{ readonly source: string }>`
          SELECT DISTINCT ${sql(column)} AS source FROM ${sql(table)}
          WHERE json_valid(${sql(column)})`;
        for (const { source } of rows) {
          const target = relocateJson(source, relocate);
          if (target === source) continue;
          yield* sql`UPDATE ${sql(table)} SET ${sql(column)} = ${target}
            WHERE ${sql(column)} = ${source}`;
        }
      }
      if (!sessionsMoved) return;
      // The provider's own session files stay on the old computer or name the old folder, so the
      // next turn starts a new session with the thread's history.
      yield* sql`
        UPDATE orchestration_v2_projection_provider_threads
        SET payload_json = json_set(payload_json, '$.nativeMetadata', json_patch(
          COALESCE(json_extract(payload_json, '$.nativeMetadata'), '{}'),
          '{"workspaceRelocated":true}'))
        WHERE json_type(payload_json, '$.nativeThreadRef') = 'object'`;
    }),
  );
});

/** A chat without a project works in its own folder, which no other step of an import creates. */
const createScratchFolders = Effect.fn("DataTransfer.createScratchFolders")(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sql = yield* SqlClient.SqlClient;
  const root = scratchFolderRoot(config.baseDir, path);
  const rows = yield* sql<{ readonly folder: string }>`
    SELECT DISTINCT json_extract(payload_json, '$.worktreePath') AS folder
    FROM orchestration_v2_projection_threads
    WHERE deleted_at IS NULL AND project_id IN (
      SELECT project_id FROM projection_projects WHERE workspace_root = ${root}
    )`;
  for (const { folder } of rows) {
    if (folder === null || path.dirname(folder) !== root) continue;
    yield* fs.makeDirectory(folder, { recursive: true });
  }
});

/** Imported settings with this computer's own values and none of the other computer's keys. */
const fitSettings = Effect.fn("DataTransfer.fitSettings")(function* (
  imported: ServerSettings,
  live: ServerSettings,
  relocate: Relocate,
  sameComputer: boolean,
) {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const adoptProviderConfig = Effect.fnUntraced(function* (saved: unknown) {
    const config = relocateTexts(saved, relocate);
    if (!Predicate.isObject(config) || !("binaryPath" in config)) return config;
    const { binaryPath, ...rest } = config;
    // A bare name is looked up on this computer; without the entry the default name is.
    const found =
      typeof binaryPath !== "string" ||
      !/[\\/]/.test(binaryPath) ||
      (yield* fs.exists(binaryPath).pipe(Effect.orElseSucceed(() => false)));
    return found ? config : rest;
  });
  const providerInstances = Object.fromEntries(
    yield* Effect.forEach(Object.entries(imported.providerInstances), ([id, instance]) =>
      Effect.map(
        adoptProviderConfig(instance.config),
        (config) =>
          [id, instance.config === undefined ? instance : { ...instance, config }] as const,
      ),
    ),
  );
  // Elsewhere, a key saved under the same name could belong to another account.
  const savedHere = sameComputer
    ? yield* fs.readDirectory(config.secretsDir).pipe(Effect.orElseSucceed(() => []))
    : [];
  const settings = mapSettingsSecrets(
    { ...imported, ...Struct.pick(live, COMPUTER_SETTINGS), providerInstances },
    ({ secretName, sensitive, redacted, value }) => ({
      value: sensitive ? "" : value,
      redacted: sensitive && redacted && savedHere.includes(secretFileName(secretName)),
    }),
  );
  return sameComputer ? withoutRedirectedSecrets(live, settings) : settings;
});

const adoptSettings = Effect.fn("DataTransfer.adoptSettings")(function* (
  file: string,
  relocate: Relocate,
  sameComputer: boolean,
) {
  const live = yield* readLiveSettings;
  const imported = yield* readSettingsFile(file);
  const settings = Option.isNone(imported)
    ? live
    : yield* fitSettings(imported.value, live, relocate, sameComputer);
  yield* writeFileStringAtomically({
    filePath: file,
    // Named as well as off: an organization's default could switch the arriving workflows on.
    contents: yield* encodeSettingsFile({ ...settings, workflowsEnabled: false }, [
      "workflowsEnabled",
    ]),
  });
});

/** Imported SSH hosts join the private keys saved on this computer; exports carry none. */
const adoptSshHosts = Effect.fn("DataTransfer.adoptSshHosts")(function* (incoming: string) {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const name of SSH_CATALOG_NAMES) {
    const file = path.join(incoming, name);
    const imported = yield* readSshHosts(file);
    if (Option.isNone(imported)) {
      yield* fs.remove(file, { force: true });
      continue;
    }
    const live = yield* readSshHosts(path.join(config.stateDir, name));
    const keys = Option.match(live, { onNone: () => [], onSome: (saved) => saved.keys });
    yield* writeFileStringAtomically({
      filePath: file,
      contents: yield* encodeSshHosts({ ...imported.value, keys }),
    });
  }
});

/** Fits an unpacked import to this computer. A failure leaves it half fitted: unpack it again. */
export const applyImport = Effect.fn("DataTransfer.applyImport")(function* (
  { manifest, review }: StagedImport,
  projectMoves: ReadonlyArray<FolderMove>,
) {
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const { incoming } = transferPaths(path, config.stateDir);
  const relocate = makeRelocatePath(
    // A project's own folder wins over a home folder with the same path.
    [...projectMoves, ...(yield* homeFolderMoves(manifest))],
    manifest.platform,
    yield* HostProcess.Platform,
  );
  const sameComputer =
    manifest.environmentId !== "" && manifest.environmentId === (yield* readEnvironmentId);
  const sessionsMoved =
    !sameComputer ||
    review.projects.some(({ sourceFolder }) => relocate(sourceFolder) !== sourceFolder);
  yield* adoptSettings(path.join(incoming, SETTINGS_NAME), relocate, sameComputer);
  yield* adoptSshHosts(incoming);
  yield* relocateDatabase(relocate, sessionsMoved).pipe(
    Effect.andThen(createScratchFolders()),
    Effect.provide(
      NodeSqliteClient.layer({ filename: path.join(incoming, DATABASE_NAME), writerWorker: true }),
    ),
  );
});
