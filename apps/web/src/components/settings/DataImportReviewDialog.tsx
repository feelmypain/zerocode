import type { DataImportProject, DataImportReview, ProjectId } from "@zerocode/contracts";
import { T, useGT, useLocale, Var } from "gt-react";
import { type ReactNode, useState } from "react";

import { dataTransfer } from "../../lib/dataTransfer";
import type { EnvironmentPresentation } from "../../state/environments";
import { useFilesystemReadAccess } from "../../state/filesystem";
import { getEnvironmentBrowsePlatform } from "../CommandPalette.logic";
import { Badge } from "../ui/badge";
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
import { FolderPickerDialog } from "./FolderPickerDialog";

interface ChosenFolder {
  readonly path: string;
  readonly missing: boolean;
}

/** The folders picked instead of the suggested ones. */
export type ChosenFolders = Readonly<Record<ProjectId, ChosenFolder>>;

export const formatTransferDay = (isoDate: string, locale: string) =>
  new Date(isoDate).toLocaleDateString(locale, { dateStyle: "medium" });

export function DataImportSummary({ review }: { readonly review: DataImportReview }) {
  const gt = useGT();
  const locale = useLocale();
  return gt(
    "From {computer}, exported {date}. {threads, plural, one {{threads} thread} other {{threads} threads}} in {projects, plural, one {{projects} project} other {{projects} projects}}.",
    {
      computer: review.sourceLabel,
      date: formatTransferDay(review.exportedAt, locale),
      threads: review.threadCount,
      projects: review.projects.length,
    },
  );
}

interface ReviewProps {
  readonly environment: EnvironmentPresentation;
  readonly label: string;
  /** When an earlier import replaced the data that this one would delete. */
  readonly replacedAt: string | null;
  readonly folders: ChosenFolders;
  readonly onFolderChange: (projectId: ProjectId, folder: ChosenFolder) => void;
  readonly onClose: () => void;
}

export function DataImportReviewDialog({
  open,
  review,
  ...props
}: ReviewProps & { readonly open: boolean; readonly review: DataImportReview | null }) {
  const [applying, setApplying] = useState(false);
  return (
    <Dialog
      open={open && review !== null}
      onOpenChange={(next) => {
        if (!next && !applying) props.onClose();
      }}
    >
      <DialogPopup className="max-w-2xl" showCloseButton={!applying}>
        {review === null ? null : (
          <ReviewContent
            review={review}
            applying={applying}
            onApplyingChange={setApplying}
            {...props}
          />
        )}
      </DialogPopup>
    </Dialog>
  );
}

function ReviewContent({
  environment,
  label,
  replacedAt,
  review,
  applying,
  onApplyingChange,
  folders,
  onFolderChange,
  onClose,
}: ReviewProps & {
  readonly review: DataImportReview;
  readonly applying: boolean;
  readonly onApplyingChange: (applying: boolean) => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const { canReadFiles } = useFilesystemReadAccess(environment.environmentId);
  const [editing, setEditing] = useState<DataImportProject | null>(null);
  const [error, setError] = useState<string | null>(null);
  const folderOf = (project: DataImportProject): ChosenFolder =>
    folders[project.projectId] ?? { path: project.folder, missing: !project.folderFound };

  const apply = async () => {
    setError(null);
    onApplyingChange(true);
    const failure = await dataTransfer.switchData(environment.environmentId, {
      type: "apply-import",
      folders: Object.fromEntries(
        review.projects.map((project) => [project.projectId, folderOf(project).path]),
      ),
    });
    onApplyingChange(false);
    setError(failure);
    if (failure === null) onClose();
  };

  // Grouped by what the server found, so a row stays in place once its folder is picked.
  const list = (found: boolean, heading: ReactNode, description?: ReactNode) => {
    const projects = review.projects.filter((project) => project.folderFound === found);
    if (projects.length === 0) return null;
    return (
      <section className="space-y-2">
        <h3 className="text-sm font-medium">{heading}</h3>
        {description ? <p className="text-sm text-muted-foreground">{description}</p> : null}
        <ul className="divide-y rounded-lg border">
          {projects.map((project) => {
            const folder = folderOf(project);
            return (
              <li key={project.projectId} className="flex items-center gap-3 px-3 py-2">
                <div className="min-w-0 flex-1">
                  <p className="flex min-w-0 items-center gap-2 text-sm">
                    <span className="min-w-0 truncate">{project.title}</span>
                    <span className="shrink-0 text-xs text-muted-foreground">
                      {gt("{count, plural, one {{count} thread} other {{count} threads}}", {
                        count: project.threadCount,
                      })}
                    </span>
                    {folder.missing ? (
                      <Badge size="sm" variant="warning">
                        <T>Not found</T>
                      </Badge>
                    ) : null}
                  </p>
                  <code className="block break-all font-mono text-xs text-muted-foreground">
                    {folder.path}
                  </code>
                </div>
                <Button
                  size="xs"
                  variant={found ? "ghost" : "outline"}
                  aria-label={gt("Change the folder of {project}", { project: project.title })}
                  disabled={applying}
                  onClick={() => setEditing(project)}
                >
                  <T context="verb, picks another folder">Change</T>
                </Button>
              </li>
            );
          })}
        </ul>
      </section>
    );
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          <T>Review the import</T>
        </DialogTitle>
        <DialogDescription>
          <DataImportSummary review={review} />
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <section className="space-y-2">
          <h3 className="text-sm font-medium">
            <T>
              What happens on <Var>{label}</Var>
            </T>
          </h3>
          <ul className="list-disc space-y-1 ps-4 text-sm text-muted-foreground">
            <li>
              <T>
                The threads, projects, and settings there are replaced. You can switch back
                afterwards.
              </T>
            </li>
            {replacedAt === null ? null : (
              <li>
                <T>
                  The data replaced on <Var>{formatTransferDay(replacedAt, locale)}</Var> is
                  deleted. To keep it, cancel the import and switch back first.
                </T>
              </li>
            )}
            <li>
              <T>ZeroCode restarts and running agents stop.</T>
            </li>
            <li>
              <T>Scheduled tasks and workflows stay off until you turn them on again.</T>
            </li>
            <li>
              <T>Sign-ins and API keys must be set up again.</T>
            </li>
          </ul>
        </section>
        {list(
          false,
          <T>Folders to check</T>,
          <T>
            These folders were not found on <Var>{label}</Var>. Choose where each project is, or
            leave it: its threads are still imported, but agents cannot work in them until the
            folder is there.
          </T>,
        )}
        {list(true, <T>Folders found</T>)}
      </DialogPanel>
      {error === null ? null : (
        <p role="alert" className="px-6 py-3 text-sm text-destructive">
          {error}
        </p>
      )}
      <DialogFooter>
        <Button variant="outline" disabled={applying} onClick={onClose}>
          <T>Close</T>
        </Button>
        <Button disabled={applying} onClick={() => void apply()}>
          {applying ? <T>Importing…</T> : <T>Import and restart</T>}
        </Button>
      </DialogFooter>
      {editing === null ? null : (
        <FolderPickerDialog
          environmentId={environment.environmentId}
          title={
            <T>
              Folder for <Var>{editing.title}</Var>
            </T>
          }
          description={
            <T>
              Choose where this project is on <Var>{label}</Var>.
            </T>
          }
          submitLabel={<T>Use folder</T>}
          near={folderOf(editing).path}
          platform={getEnvironmentBrowsePlatform(environment.serverConfig?.environment.platform.os)}
          canBrowse={canReadFiles}
          onChoose={(folder, missing) => {
            onFolderChange(editing.projectId, { path: folder.path, missing });
            setEditing(null);
          }}
          onClose={() => setEditing(null)}
        />
      )}
    </>
  );
}
