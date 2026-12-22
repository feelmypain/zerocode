import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { resolveAssetUrl } from "@zerocode/client-runtime/state/assets";
import {
  AuthEnvironmentMaintainScope,
  type DataExportState,
  type DataImportReview,
  type DataImportState,
  type DataTransferStatus,
  type EnvironmentId,
} from "@zerocode/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { useGT, useLocale } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ErrorBanner } from "../../components/ui/ErrorBanner";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { Progress } from "../../components/ui/Progress";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { formatBytes } from "../../lib/formatBytes";
import { useEnvironmentPresentation } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScopeDenied, usePreparedConnection } from "../../state/session";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import {
  chooseDataImport,
  chosenFoldersAtom,
  dataTransfer,
  deleteDataExport,
  shareDataExport,
} from "./data-transfer";

/** Exports everything one environment holds, or replaces it with another computer's export. */
export function SettingsDataTransferRouteScreen({
  route,
}: StaticScreenProps<{ readonly environmentId: EnvironmentId }>) {
  const { environmentId } = route.params;
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { presentation } = useEnvironmentPresentation(environmentId);
  const denied = useEnvironmentScopeDenied(environmentId, AuthEnvironmentMaintainScope);
  const status: DataTransferStatus | null = AsyncResult.getOrElse(
    useAtomValue(serverEnvironment.dataTransfer({ environmentId, input: {} })),
    () => null,
  );
  const importStatus = status?.import.status;
  const switching = importStatus === "applying" || importStatus === "restarting";
  const connected = presentation?.connection.phase === "connected";
  const problem =
    presentation === null
      ? gt("This environment is no longer saved on this device.")
      : denied
        ? gt("This connection does not have permission to manage the environment.")
        : connected || switching
          ? null
          : gt("Connect this environment to manage it.");
  const section = {
    environmentId,
    label: presentation?.entry.target.label ?? "",
    disabled: status === null || !connected || switching,
  };

  return (
    <SettingsScreen title={gt("Move to another computer")}>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {problem ? <Text className="px-2 text-sm text-foreground-muted">{problem}</Text> : null}
        {presentation === null || denied ? null : (
          <>
            <ExportSection {...section} state={status?.export} />
            <ImportSection {...section} state={status?.import} />
            {status?.import.status === "review" ? (
              <ImportReview
                {...section}
                review={status.import}
                replacedAt={status.previous?.replacedAt ?? null}
              />
            ) : null}
            {status?.previous ? (
              <ReplacedDataSection
                {...section}
                // The server refuses both of its actions while an import is open.
                disabled={
                  section.disabled || (importStatus !== "idle" && importStatus !== "failed")
                }
                replacedAt={status.previous.replacedAt}
              />
            ) : null}
          </>
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

interface SectionProps {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly disabled: boolean;
}

/** Runs one action at a time and shows why it failed. */
function useTransferAction() {
  const [pending, setPending] = useState(false);
  const run = async (action: () => Promise<string | null>, failureTitle: string) => {
    setPending(true);
    const failure = await action();
    setPending(false);
    if (failure !== null) Dialog.alert(failureTitle, failure);
  };
  return { pending, run };
}

const formatTransferDay = (isoDate: string, locale: string) =>
  new Date(isoDate).toLocaleDateString(locale, { dateStyle: "medium" });

function TransferProgress(props: {
  readonly label: string;
  readonly text: string;
  readonly percent: number;
}) {
  return (
    <>
      <ListRowLayout label={props.text} />
      <Progress className="px-4 pb-3" label={props.label} value={props.percent / 100} />
    </>
  );
}

function ExportSection({
  environmentId,
  label,
  disabled,
  state,
}: SectionProps & { readonly state: DataExportState | undefined }) {
  const gt = useGT();
  const { pending, run } = useTransferAction();
  const locked = disabled || pending;

  const renderRows = () => {
    switch (state?.status) {
      case "running": {
        const percent = Math.floor(state.progress * 100);
        return (
          <>
            <TransferProgress
              label={gt("Export progress")}
              text={gt("Exporting, {percent}%", { percent })}
              percent={percent}
            />
            <ListActionRow
              icon="xmark"
              label={gt("Cancel the export")}
              disabled={locked}
              onPress={() =>
                void run(
                  () => dataTransfer.runAction(environmentId, { type: "discard-export" }),
                  gt("Could not cancel the export"),
                )
              }
            />
          </>
        );
      }
      case "ready":
        return (
          <>
            <ShareExportRow environmentId={environmentId} disabled={locked} file={state} />
            <ListActionRow
              icon="trash"
              tone="danger"
              label={gt("Delete the export")}
              disabled={locked}
              onPress={() =>
                void run(
                  () => deleteDataExport(environmentId, state.fileName),
                  gt("Could not delete the export"),
                )
              }
            />
          </>
        );
      default:
        return (
          <>
            {state?.status === "failed" ? (
              <ListRowLayout icon="exclamationmark.triangle" tone="danger" label={state.reason} />
            ) : null}
            <ListActionRow
              icon={state?.status === "failed" ? "arrow.clockwise" : "tray.and.arrow.up"}
              label={
                state?.status === "failed" ? gt("Try again") : gt("Export", { $context: "verb" })
              }
              disabled={locked}
              onPress={() =>
                void run(
                  () => dataTransfer.runAction(environmentId, { type: "start-export" }),
                  gt("Could not start the export"),
                )
              }
            />
          </>
        );
    }
  };

  return (
    <SettingsSection
      title={gt("Export your data")}
      footer={gt(
        "Saves threads, projects, settings, and attachments on {environment} to one file. Project code, sign-ins, and API keys are not in it. Anyone with the file can read your threads, so keep it private.",
        { environment: label },
      )}
    >
      {renderRows()}
    </SettingsSection>
  );
}

function ShareExportRow({
  environmentId,
  disabled,
  file,
}: Omit<SectionProps, "label"> & {
  readonly file: Extract<DataExportState, { status: "ready" }>;
}) {
  const gt = useGT();
  const connection = Option.getOrNull(usePreparedConnection(environmentId));
  const url = connection && resolveAssetUrl(connection.httpBaseUrl, file.downloadPath);
  const { pending, run } = useTransferAction();
  const download = useRef<AbortController | null>(null);
  // oxlint-disable-next-line zerocode/no-unreasoned-state-sync -- stops the download once the export is deleted or the page is closed
  useEffect(() => () => download.current?.abort(), []);
  return (
    <ListActionRow
      icon="square.and.arrow.up"
      label={gt("Save or share")}
      description={`${file.fileName} · ${formatBytes(file.sizeBytes)}`}
      disabled={disabled || url === null}
      loading={pending}
      onPress={() => {
        if (url === null) return;
        const request = new AbortController();
        download.current = request;
        void run(
          () => shareDataExport(url, file.fileName, request.signal),
          gt("Could not share file"),
        );
      }}
    />
  );
}

function ImportSection({
  environmentId,
  label,
  disabled,
  state: reported,
}: SectionProps & { readonly state: DataImportState | undefined }) {
  const gt = useGT();
  const locale = useLocale();
  const upload = useAtomValue(dataTransfer.uploadAtom(environmentId));
  // Offline, the server hears of a cancelled upload only after a reconnect.
  const state: DataImportState | undefined =
    upload === "cancelling" ? { status: "idle" } : reported;
  const { pending, run } = useTransferAction();
  const cancelRow = (rowLabel: string, failureTitle: string) => (
    <ListActionRow
      icon="xmark"
      label={rowLabel}
      disabled={pending || (disabled && upload !== "sending")}
      onPress={() => void run(() => dataTransfer.cancelImport(environmentId), failureTitle)}
    />
  );

  const renderRows = () => {
    switch (state?.status) {
      case "uploading": {
        const percent = Math.floor((state.receivedBytes / state.sizeBytes) * 100);
        return (
          <>
            <TransferProgress
              label={gt("Import progress")}
              text={
                upload === "sending"
                  ? gt("Uploading, {percent}%. Keep the app open.", { percent })
                  : gt(
                      "Uploading, {percent}%, but not from this app. If the upload has stopped, cancel it and choose the file again.",
                      { percent },
                    )
              }
              percent={percent}
            />
            {cancelRow(gt("Cancel the import"), gt("Could not cancel"))}
          </>
        );
      }
      case "preparing": {
        const percent = Math.floor(state.progress * 100);
        return (
          <>
            <TransferProgress
              label={gt("Import progress")}
              text={gt("Preparing, {percent}%", { percent })}
              percent={percent}
            />
            {cancelRow(gt("Cancel the import"), gt("Could not cancel"))}
          </>
        );
      }
      case "review":
        return (
          <>
            <ListRowLayout
              icon="info.circle"
              label={gt(
                "From {computer}, exported {date}. {threads, plural, one {{threads} thread} other {{threads} threads}} in {projects, plural, one {{projects} project} other {{projects} projects}}.",
                {
                  computer: state.sourceLabel,
                  date: formatTransferDay(state.exportedAt, locale),
                  threads: state.threadCount,
                  projects: state.projects.length,
                },
              )}
            />
            {cancelRow(gt("Cancel the import"), gt("Could not cancel"))}
          </>
        );
      case "applying":
        return (
          <ListRowLayout
            icon="tray.and.arrow.down"
            label={gt("Importing the data into {environment}.", { environment: label })}
          />
        );
      case "restarting":
        return (
          <ListRowLayout
            icon="arrow.clockwise"
            label={gt("ZeroCode is restarting on {environment}. This can take a minute.", {
              environment: label,
            })}
          />
        );
      case "restart-needed":
        return (
          <>
            <ListRowLayout
              icon="exclamationmark.circle"
              label={gt("To finish, stop ZeroCode on {environment} and start it again.", {
                environment: label,
              })}
            />
            {cancelRow(gt("Cancel the change"), gt("Could not cancel"))}
          </>
        );
      default:
        return (
          <>
            {state?.status === "failed" ? (
              <ListRowLayout icon="exclamationmark.triangle" tone="danger" label={state.reason} />
            ) : null}
            <ListActionRow
              icon="doc"
              label={gt("Choose file")}
              disabled={disabled || upload !== null}
              loading={pending}
              onPress={() =>
                void run(
                  () => chooseDataImport({ environmentId, label }),
                  gt("Could not send the file to {environment}", { environment: label }),
                )
              }
            />
            {state?.status === "failed"
              ? cancelRow(gt("Dismiss"), gt("Could not dismiss the message"))
              : null}
          </>
        );
    }
  };

  return (
    <SettingsSection
      title={gt("Import your data")}
      footer={gt(
        "Replaces the threads, projects, and settings on {environment} with those in an export file. Nothing changes until you confirm. Only import files you trust.",
        { environment: label },
      )}
    >
      {renderRows()}
    </SettingsSection>
  );
}

function ImportReview({
  environmentId,
  label,
  disabled,
  review,
  replacedAt,
}: SectionProps & {
  readonly review: DataImportReview;
  /** When an earlier import replaced the data that this one would delete. */
  readonly replacedAt: string | null;
}) {
  const gt = useGT();
  const locale = useLocale();
  const navigation = useNavigation();
  const chosen = useAtomValue(chosenFoldersAtom(environmentId));
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const projects = review.projects.map((project) => ({
    ...project,
    ...(chosen[project.projectId] ?? { path: project.folder, missing: !project.folderFound }),
  }));

  const apply = async () => {
    setError(null);
    setApplying(true);
    const failure = await dataTransfer.switchData(environmentId, {
      type: "apply-import",
      folders: Object.fromEntries(projects.map(({ projectId, path }) => [projectId, path])),
    });
    setApplying(false);
    setError(failure);
  };

  // Grouped by what the server found, so a row stays in place once its folder is picked.
  const renderFolders = (found: boolean, title: string, footer?: string) => {
    const group = projects.filter((project) => project.folderFound === found);
    if (group.length === 0) return null;
    return (
      <SettingsSection title={title} footer={footer}>
        {group.map((project) => (
          <ListRow
            key={project.projectId}
            icon={project.missing ? "exclamationmark.triangle" : "folder"}
            label={project.title}
            description={[
              gt("{count, plural, one {{count} thread} other {{count} threads}}", {
                count: project.threadCount,
              }),
              project.path,
            ].join(" · ")}
            detail={project.missing ? gt("Not found") : undefined}
            disabled={disabled || applying}
            onPress={() =>
              navigation.navigate("SettingsDataImportFolder", {
                environmentId,
                projectId: project.projectId,
                projectTitle: project.title,
                folder: project.path,
              })
            }
          />
        ))}
      </SettingsSection>
    );
  };

  return (
    <>
      {renderFolders(
        false,
        gt("Folders to check"),
        gt(
          "These folders were not found on {environment}. Choose where each project is, or leave it: its threads are still imported, but agents cannot work in them until the folder is there.",
          { environment: label },
        ),
      )}
      {error === null ? null : <ErrorBanner message={error} />}
      <Button
        tone="primary"
        fullWidth
        label={gt("Import and restart")}
        disabled={disabled}
        loading={applying}
        onPress={() =>
          Dialog.confirm({
            title: gt("What happens on {environment}", { environment: label }),
            message: [
              gt(
                "The threads, projects, and settings there are replaced. You can switch back afterwards.",
              ),
              ...(replacedAt === null
                ? []
                : [
                    gt(
                      "The data replaced on {date} is deleted. To keep it, cancel the import and switch back first.",
                      { date: formatTransferDay(replacedAt, locale) },
                    ),
                  ]),
              gt("ZeroCode restarts and running agents stop."),
              gt("Scheduled tasks and workflows stay off until you turn them on again."),
              gt("Sign-ins and API keys must be set up again."),
            ].join("\n\n"),
            confirmText: gt("Import and restart"),
            onConfirm: () => void apply(),
          })
        }
      />
      {renderFolders(true, gt("Folders found"))}
    </>
  );
}

function ReplacedDataSection({
  environmentId,
  label,
  disabled,
  replacedAt,
}: SectionProps & { readonly replacedAt: string }) {
  const gt = useGT();
  const locale = useLocale();
  const { pending, run } = useTransferAction();
  const locked = disabled || pending;
  return (
    <SettingsSection
      title={gt("Replaced data")}
      footer={gt(
        "Replaced on {date}. You can switch {environment} back to it, or delete it to free disk space.",
        { date: formatTransferDay(replacedAt, locale), environment: label },
      )}
    >
      <ListActionRow
        icon="arrow.uturn.backward"
        label={gt("Switch back")}
        disabled={locked}
        onPress={() =>
          Dialog.confirm({
            title: gt("Switch back to the replaced data?"),
            message: gt(
              "ZeroCode restarts on {environment} and running agents stop. The data there now is kept, so you can switch again.",
              { environment: label },
            ),
            confirmText: gt("Switch back"),
            onConfirm: () =>
              void run(
                () => dataTransfer.switchData(environmentId, { type: "restore-previous" }),
                gt("Could not switch back"),
              ),
          })
        }
      />
      <ListActionRow
        icon="trash"
        tone="danger"
        label={gt("Delete the replaced data")}
        disabled={locked}
        onPress={() =>
          Dialog.confirm({
            title: gt("Delete the replaced data?"),
            message: gt(
              "This frees disk space on {environment}, but you cannot switch back afterwards. This cannot be undone.",
              { environment: label },
            ),
            confirmText: gt("Delete"),
            destructive: true,
            onConfirm: () =>
              void run(
                () => dataTransfer.runAction(environmentId, { type: "delete-previous" }),
                gt("Could not delete the replaced data"),
              ),
          })
        }
      />
    </SettingsSection>
  );
}
