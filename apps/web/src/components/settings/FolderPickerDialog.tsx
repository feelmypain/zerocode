import {
  filterFilesystemBrowseEntries,
  getFilesystemBrowsePath,
} from "@zerocode/client-runtime/state/filesystem";
import {
  appendBrowsePathSegment,
  ensureBrowseDirectoryPath,
  getBrowseParentPath,
} from "@zerocode/client-runtime/state/projects";
import {
  type EnvironmentId,
  FilesystemBrowseError,
  type ProjectTrackedFolder,
} from "@zerocode/contracts";
import * as Schema from "effect/Schema";
import { T, Var } from "gt-react";
import { FolderIcon } from "lucide-react";
import { type ReactNode, useId, useState } from "react";

import { filesystemEnvironment } from "../../state/filesystem";
import { useEnvironmentQuery } from "../../state/query";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { resolveTrackedFolderInput } from "./trackedFolders.logic";

const BROWSE_SUGGESTION_LIMIT = 100;
const HOME_FOLDER = "~/";
const isFilesystemBrowseError = Schema.is(FilesystemBrowseError);

/** Picks a folder on an environment's machine, by browsing or by typing its path. */
export function FolderPickerDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly title: ReactNode;
  readonly description: ReactNode;
  readonly submitLabel: ReactNode;
  /** The listing starts beside this folder, or at its closest parent that exists. */
  readonly near: string;
  readonly platform: string;
  readonly canBrowse: boolean;
  readonly busy?: boolean;
  /** `missing` is true when the machine was asked and has no such folder. */
  readonly onChoose: (folder: ProjectTrackedFolder, missing: boolean) => void;
  readonly onClose: () => void;
}) {
  const inputId = useId();
  const [start, setStart] = useState(
    () => getBrowseParentPath(props.near) ?? ensureBrowseDirectoryPath(props.near),
  );
  const [entered, setEntered] = useState<string | null>(null);
  const query = entered ?? start;
  const browsePath = getFilesystemBrowsePath(query, props.platform, props.canBrowse);
  const browseQuery = useEnvironmentQuery(
    browsePath.isBrowsing && browsePath.directoryPath.length > 0
      ? filesystemEnvironment.browse({
          environmentId: props.environmentId,
          input: { partialPath: browsePath.directoryPath, cwd: props.near },
        })
      : null,
  );
  const { visibleEntries, exactEntry } = filterFilesystemBrowseEntries(
    browseQuery.data?.entries ?? [],
    browsePath.filterQuery,
  );
  const folder = resolveTrackedFolderInput({
    query,
    listedDirectoryPath: browseQuery.data?.parentPath ?? null,
    exactEntryPath: exactEntry?.fullPath ?? null,
  });
  // Windows and macOS find a folder typed in another case.
  const typedName = browsePath.filterQuery.toLowerCase();
  const listed =
    browseQuery.data !== null &&
    (typedName === "" || visibleEntries.some((entry) => entry.name.toLowerCase() === typedName));
  const missing = browsePath.isBrowsing && !browseQuery.isPending && !listed;
  const parentPath = browsePath.canBrowseUp ? browsePath.parentPath : null;
  const { failure } = browseQuery;
  const directoryMissing = isFilesystemBrowseError(failure) && failure.pathMissing === true;
  // `near` can name folders of another computer, so start at the closest one that exists here,
  // or at home when even its drive is missing.
  if (entered === null && directoryMissing && start !== HOME_FOLDER) {
    setStart(parentPath ?? HOME_FOLDER);
  }
  const hiddenCount = Math.max(0, visibleEntries.length - BROWSE_SUGGESTION_LIMIT);
  const rowClassName =
    "flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-start text-sm outline-none hover:bg-muted/50 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring";

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <DialogPopup>
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            if (folder && !props.busy) props.onChoose(folder, missing);
          }}
        >
          <DialogHeader>
            <DialogTitle>{props.title}</DialogTitle>
            <DialogDescription>{props.description}</DialogDescription>
            <div className="flex flex-col gap-2 pt-1">
              <Label htmlFor={inputId}>
                <T>Folder path</T>
              </Label>
              <Input
                id={inputId}
                font="mono"
                autoComplete="off"
                spellCheck={false}
                placeholder="/path/to/repository"
                value={query}
                onChange={(event) => setEntered(event.currentTarget.value)}
              />
            </div>
          </DialogHeader>
          <DialogPanel>
            <div className="-mx-2 flex min-h-40 flex-col">
              {parentPath !== null ? (
                <button
                  type="button"
                  className={rowClassName}
                  onClick={() => setEntered(parentPath)}
                >
                  <FolderIcon className="size-4 shrink-0 text-muted-foreground" />
                  ..
                </button>
              ) : null}
              {visibleEntries.slice(0, BROWSE_SUGGESTION_LIMIT).map((entry) => (
                <button
                  key={entry.fullPath}
                  type="button"
                  className={rowClassName}
                  onClick={() =>
                    setEntered(appendBrowsePathSegment(browsePath.directoryPath, entry.name))
                  }
                >
                  <FolderIcon className="size-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 truncate">{entry.name}</span>
                </button>
              ))}
              {directoryMissing ? (
                <p role="status" className="px-2 py-1.5 text-sm text-muted-foreground">
                  <T>This folder does not exist.</T>
                </p>
              ) : browseQuery.error ? (
                <p role="alert" className="px-2 py-1.5 text-sm text-muted-foreground">
                  {browseQuery.error}
                </p>
              ) : browseQuery.isPending && browseQuery.data === null ? (
                <p role="status" className="px-2 py-1.5 text-sm text-muted-foreground">
                  <T>Loading folders…</T>
                </p>
              ) : hiddenCount > 0 ? (
                <p className="px-2 py-1.5 text-xs text-muted-foreground">
                  <T>
                    <Var>{hiddenCount}</Var> more. Keep typing to narrow the list.
                  </T>
                </p>
              ) : !props.canBrowse ? (
                <p className="px-2 py-1.5 text-sm text-muted-foreground">
                  <T>This connection cannot browse folders. Enter an absolute path.</T>
                </p>
              ) : null}
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={props.onClose}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={folder === null || props.busy}>
              {props.submitLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
