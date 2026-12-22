import { type DataImportReview, DataTransferError, type ProjectId } from "@zerocode/contracts";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { Argument, Command, Flag, GlobalFlag, Prompt } from "effect/cli";

import * as BootService from "../cloud/bootService.ts";
import * as ServerConfig from "../config.ts";
import { applyImport, checkFolders } from "../dataTransfer/applyImport.ts";
import { exportData, exportFileName } from "../dataTransfer/exportData.ts";
import { transferPaths } from "../dataTransfer/exportFormat.ts";
import { stageImport } from "../dataTransfer/stageImport.ts";
import { planSwap, readReplacedData, runPlannedSwap } from "../dataTransfer/swapData.ts";
import type { ReportProgress } from "../dataTransfer/transferFiles.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";
import { formatBytes } from "./doctor.ts";
import * as CliService from "./service.ts";

const count = (amount: number, noun: string) => `${amount} ${noun}${amount === 1 ? "" : "s"}`;
const day = (iso: string) => iso.slice(0, 10);

/** Counts up on one line in a terminal: a large database takes a minute or more. */
const withProgress = Effect.fnUntraced(function* <A, E, R>(
  label: string,
  work: (onProgress: ReportProgress) => Effect.Effect<A, E, R>,
) {
  if (!process.stdout.isTTY) {
    yield* Console.log(`${label}...`);
    return yield* work(() => {});
  }
  let shown = -1;
  const show = (progress: number) => {
    const percent = Math.floor(progress * 100);
    if (percent === shown) return;
    shown = percent;
    process.stdout.write(`\r${label}... ${percent}%`);
  };
  show(0);
  return yield* work(show).pipe(Effect.ensuring(Effect.sync(() => process.stdout.write("\n"))));
});

export const runExport = Effect.fn("cli.export")(function* (file: Option.Option<string>) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const target = path.resolve(Option.getOrElse(file, () => "."));
  const inFolder = yield* fs.stat(target).pipe(
    Effect.map((info) => info.type === "Directory"),
    Effect.orElseSucceed(() => false),
  );
  const destination = inFolder ? path.join(target, yield* exportFileName) : target;
  if (yield* fs.exists(destination)) {
    return yield* new DataTransferError({ reason: `${destination} already exists.` });
  }
  yield* withProgress("Exporting", (onProgress) => exportData(destination, onProgress));
  const size = Number((yield* fs.stat(destination)).size);
  yield* Console.log(
    `Wrote ${destination} (${formatBytes(size)}).
Whoever has this file can read your threads. Project folders, sign-ins and API keys are not in it.
On the other computer, run: zerocode import <file>`,
  );
});

const showReview = Effect.fnUntraced(function* (review: DataImportReview) {
  yield* Console.log(
    `\nMade on ${review.sourceLabel} on ${day(review.exportedAt)}: ${count(review.projects.length, "project")}, ${count(review.threadCount, "thread")}.\n`,
  );
  for (const project of review.projects) {
    yield* Console.log(
      `  ${project.title} (${count(project.threadCount, "thread")})\n    from ${project.sourceFolder}\n    to   ${project.folder}${project.folderFound ? "" : "  (not found)"}`,
    );
  }
});

/** Where each project goes: from `--folder`, from a question, or as suggested. */
const chooseFolders = Effect.fnUntraced(function* (
  projects: DataImportReview["projects"],
  given: Readonly<Record<string, string>>,
  ask: boolean,
) {
  const unknown = Object.keys(given).find(
    (folder) => !projects.some((project) => project.sourceFolder === folder),
  );
  if (unknown !== undefined) {
    return yield* new DataTransferError({ reason: `No project in this export used ${unknown}.` });
  }
  const chosen: Record<ProjectId, string> = {};
  for (const { projectId, title, sourceFolder, folder, folderFound } of projects) {
    chosen[projectId] =
      given[sourceFolder] ??
      (ask && !folderFound
        ? yield* Prompt.run(Prompt.String({ message: `Folder for ${title}`, default: folder }))
        : folder);
  }
  return chosen;
});

const confirm = (message: string) => Prompt.run(Prompt.Confirm({ message, initial: false }));

interface ImportOptions {
  readonly yes: boolean;
  readonly interactive?: boolean;
}
const mayAsk = (options: ImportOptions) =>
  !options.yes && (options.interactive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY));

const swapNow = Effect.fnUntraced(function* (kind: "import" | "restore") {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* planSwap(kind);
  const reason = yield* runPlannedSwap();
  if (reason === null) return;
  // Said here, so the next start need not say it again.
  yield* fs.remove(transferPaths(path, config.stateDir).failure, { force: true });
  return yield* new DataTransferError({ reason });
});

/** Needs the server lock: it replaces the database. */
export const runImport = Effect.fn("cli.import")(function* (
  file: string,
  folders: Readonly<Record<string, string>>,
  options: ImportOptions,
) {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { incoming } = transferPaths(path, config.stateDir);
  // As at every server start, so a swap that is still planned comes first.
  yield* runPlannedSwap();
  const applied = yield* Effect.gen(function* () {
    const staged = yield* withProgress("Reading the export", (onProgress) =>
      stageImport(path.resolve(file), onProgress),
    );
    const { projects } = staged.review;
    yield* showReview(staged.review);
    const chosen = yield* chooseFolders(projects, folders, mayAsk(options));
    const moves = yield* checkFolders(projects, chosen);
    yield* Console.log(
      "\nThis replaces all threads, projects and settings on this computer. What is here now is kept until the next import.",
    );
    const replaced = yield* readReplacedData;
    if (replaced !== null) {
      yield* Console.log(
        `It deletes the data kept from before ${day(replaced.replacedAt)}. To keep that, stop here and run: zerocode import --undo`,
      );
    }
    if (!options.yes && !mayAsk(options)) {
      yield* Console.log("Nothing was changed. To import, run this again with --yes.");
      return null;
    }
    if (!options.yes && !(yield* confirm("Replace the ZeroCode data on this computer?"))) {
      yield* Console.log("Nothing was changed.");
      return null;
    }
    yield* applyImport(staged, moves);
    return staged.review;
  }).pipe(
    Effect.catchTags({ QuitError: () => Effect.succeed(null) }),
    Effect.onExit((exit) =>
      exit._tag === "Success" && exit.value !== null
        ? Effect.void
        : fs.remove(incoming, { recursive: true, force: true }).pipe(Effect.ignore({ log: true })),
    ),
  );
  if (applied === null) return;
  yield* swapNow("import");
  yield* Console.log(
    `Imported ${count(applied.projects.length, "project")} and ${count(applied.threadCount, "thread")}.
Sign in to your providers again. Scheduled tasks and workflows are off until you turn them on.
To go back to the earlier data, run: zerocode import --undo`,
  );
});

/** Needs the server lock: it replaces the database. */
export const runUndo = Effect.fn("cli.import.undo")(function* (options: ImportOptions) {
  yield* runPlannedSwap();
  const replaced = yield* readReplacedData;
  if (replaced === null) {
    return yield* new DataTransferError({ reason: "There is no earlier data to go back to." });
  }
  yield* Console.log(
    `This switches back to the data from before ${day(replaced.replacedAt)}. What is here now is kept, so you can switch again.`,
  );
  if (!options.yes) {
    if (!mayAsk(options)) {
      return yield* Console.log("Nothing was changed. To switch back, run this again with --yes.");
    }
    const confirmed = yield* confirm("Switch back?").pipe(
      Effect.catchTags({ QuitError: () => Effect.succeed(false) }),
    );
    if (!confirmed) return yield* Console.log("Nothing was changed.");
  }
  yield* swapNow("restore");
  yield* Console.log("Switched back to the earlier data.");
});

export const exportCommand = Command.make("export", {
  ...projectLocationFlags,
  file: Argument.String("file").pipe(
    Argument.withDescription("The file to write, or a folder for it. Defaults to this folder."),
    Argument.optional,
  ),
}).pipe(
  Command.withDescription(
    "Write your threads, projects and settings to one file, to move them to another computer. ZeroCode can keep running.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const config = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel);
      yield* runExport(flags.file).pipe(Effect.provide(ServerConfig.layer(config)));
    }),
  ),
);

export const importCommand = Command.make("import", {
  ...projectLocationFlags,
  file: Argument.String("file").pipe(
    Argument.withDescription("A file that `zerocode export` or Settings wrote."),
    Argument.optional,
  ),
  folder: Flag.KeyValuePair("folder").pipe(
    Flag.withDescription("Where a project's folder is here: --folder old=new. Can be repeated."),
    Flag.withDefault({}),
  ),
  undo: Flag.Boolean("undo").pipe(
    Flag.withDescription("Switch back to the data that the last import replaced."),
    Flag.withDefault(false),
  ),
  yes: Flag.Boolean("yes").pipe(
    Flag.withDescription("Replace the data without asking."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Replace the ZeroCode data on this computer with an export from another one. Pauses the background service as needed.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      if (flags.undo === Option.isSome(flags.file)) {
        return yield* new DataTransferError({
          reason: "Give the file to import, or --undo to switch back to the earlier data.",
        });
      }
      const config = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel);
      yield* Effect.gen(function* () {
        const service = yield* BootService.BootService;
        yield* service.withStopped(
          ServerOwnership.holdServerOwnershipLock(config.serverRuntimeStatePath).pipe(
            Effect.andThen(
              Option.match(flags.file, {
                onNone: () => runUndo(flags),
                onSome: (file) => runImport(file, flags.folder, flags),
              }),
            ),
            Effect.scoped,
          ),
        );
      }).pipe(Effect.provide([CliService.layer(config), ServerConfig.layer(config)]));
    }),
  ),
);
