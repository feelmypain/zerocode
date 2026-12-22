import { useAtomValue } from "@effect/atom-react";
import { resolveAssetUrl } from "@zerocode/client-runtime/state/assets";
import type {
  DataExportState,
  DataImportState,
  DataTransferStatus,
  ProjectId,
} from "@zerocode/contracts";
import { AsyncResult } from "effect/reactivity";
import { T, useGT, useLocale, Var } from "gt-react";
import { type ReactNode, useRef, useState } from "react";

import { dataTransfer, uploadDataImport } from "../../lib/dataTransfer";
import { formatBytes } from "../../lib/formatBytes";
import { environmentAtomList, environmentIdsKey } from "../../state/environmentAtomList";
import { type EnvironmentPresentation, useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { readPreparedConnection } from "../../state/session";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import {
  type ChosenFolders,
  DataImportReviewDialog,
  DataImportSummary,
  formatTransferDay,
} from "./DataImportReviewDialog";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { settingsScopeEnvironmentLabel } from "./settingsScopeAxis";
import { useSearchableSetting } from "./settingsSearch";

const transferPermissionsAtom = environmentAtomList(
  "web-data-transfer-permissions",
  serverEnvironment.runDataTransferAction.permissionAtom,
);

/** Exports everything one environment holds, or replaces it with another computer's export. */
export function DataTransferSection() {
  const gt = useGT();
  const { scope, environments } = useSettingsScope();
  const { environments: allEnvironments } = useEnvironments();
  // Offline ones count, so the section stays while an import restarts its server.
  const capable =
    scope.kind === "project" || scope.kind === "checkout"
      ? []
      : environments.filter(
          (environment) => environment.serverConfig?.environment.capabilities.dataTransfer === true,
        );
  const permissions = useAtomValue(
    transferPermissionsAtom(
      environmentIdsKey(capable.map((environment) => environment.environmentId)),
    ),
  );
  const [environment] = capable;
  if (environment === undefined || !permissions.includes(true)) return null;
  return (
    <SettingsSection id="data-transfer" title={gt("Move to another computer")}>
      {scope.environmentIds.length === 1 ? (
        <TransferRows
          key={environment.environmentId}
          environment={environment}
          label={settingsScopeEnvironmentLabel(environment, allEnvironments)}
        />
      ) : (
        <SettingsRow
          title={gt("Export or import your data")}
          description={gt(
            "Choose one environment at the top of this page to export its data or import into it.",
          )}
        />
      )}
    </SettingsSection>
  );
}

interface RowProps {
  readonly environment: EnvironmentPresentation;
  readonly label: string;
  readonly disabled: boolean;
}

function TransferRows({ environment, label }: Omit<RowProps, "disabled">) {
  const status: DataTransferStatus | null = AsyncResult.getOrElse(
    useAtomValue(
      serverEnvironment.dataTransfer({ environmentId: environment.environmentId, input: {} }),
    ),
    () => null,
  );
  const row: RowProps = {
    environment,
    label,
    disabled:
      status === null ||
      environment.connection.phase !== "connected" ||
      status.import.status === "applying" ||
      status.import.status === "restarting",
  };
  return (
    <>
      <ExportRow {...row} state={status?.export} />
      <ImportRow
        {...row}
        state={status?.import}
        replacedAt={status?.previous?.replacedAt ?? null}
      />
      {status?.previous ? (
        <ReplacedDataRow
          {...row}
          // The server refuses both of its actions while an import is open.
          disabled={
            row.disabled || (status.import.status !== "idle" && status.import.status !== "failed")
          }
          replacedAt={status.previous.replacedAt}
        />
      ) : null}
    </>
  );
}

/** Runs one action at a time and shows why it failed. */
function useTransferAction() {
  const [pending, setPending] = useState(false);
  const run = async (action: () => Promise<string | null>, failureTitle: string) => {
    setPending(true);
    const failure = await action();
    setPending(false);
    if (failure !== null) {
      toastManager.add({ type: "error", title: failureTitle, description: failure });
    }
  };
  return { pending, run };
}

function TransferProgress({
  label,
  percent,
  children,
}: {
  readonly label: string;
  readonly percent: number;
  readonly children: ReactNode;
}) {
  return (
    <div className="max-w-2xl space-y-1.5 pt-1">
      <div
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        className="h-1 overflow-hidden rounded-full bg-muted-foreground/20"
      >
        <div
          className="h-full bg-primary transition-[width] duration-200"
          style={{ width: `${percent}%` }}
        />
      </div>
      <p>{children}</p>
    </div>
  );
}

function FailureReason({ children }: { readonly children: string }) {
  return (
    <p role="alert" className="text-destructive">
      {children}
    </p>
  );
}

function ExportRow({
  environment,
  label,
  disabled,
  state,
}: RowProps & { readonly state: DataExportState | undefined }) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const { environmentId } = environment;
  const { pending, run } = useTransferAction();
  const locked = disabled || pending;
  const discard = (failureTitle: string) =>
    void run(() => dataTransfer.runAction(environmentId, { type: "discard-export" }), failureTitle);

  const download = async (file: Extract<DataExportState, { status: "ready" }>) => {
    const connection = readPreparedConnection(environmentId);
    const url = connection && resolveAssetUrl(connection.httpBaseUrl, file.downloadPath);
    if (!url) return gt("The environment is not connected.");
    if (window.desktopBridge) {
      return (await window.desktopBridge.downloadFile(url)) === "failed"
        ? gt("The file could not be saved. Try again.")
        : null;
    }
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = file.fileName;
    anchor.click();
    return null;
  };

  const renderStatus = () => {
    switch (state?.status) {
      case "running": {
        const percent = Math.floor(state.progress * 100);
        return (
          <TransferProgress label={gt("Export progress")} percent={percent}>
            {gt("Exporting, {percent}%", { percent })}
          </TransferProgress>
        );
      }
      case "ready":
        return (
          <p className="break-all text-foreground">
            {state.fileName} · {formatBytes(state.sizeBytes)}
          </p>
        );
      case "failed":
        return <FailureReason>{state.reason}</FailureReason>;
      default:
        return null;
    }
  };

  return (
    <SettingsRow
      {...setting("data-export")}
      description={gt(
        "Saves threads, projects, settings, and attachments on {environment} to one file. Project code, sign-ins, and API keys are not in it. Anyone with the file can read your threads, so keep it private.",
        { environment: label },
      )}
      status={renderStatus()}
      control={
        state?.status === "running" ? (
          <Button
            size="sm"
            variant="outline"
            aria-label={gt("Cancel the export")}
            disabled={locked}
            onClick={() => discard(gt("Could not cancel the export"))}
          >
            <T>Cancel</T>
          </Button>
        ) : state?.status === "ready" ? (
          <>
            <Button
              size="sm"
              variant="outline"
              disabled={locked}
              onClick={() => void run(() => download(state), gt("Could not download the export"))}
            >
              <T>Download</T>
            </Button>
            <Button
              size="sm"
              variant="ghost"
              aria-label={gt("Delete the export")}
              disabled={locked}
              onClick={() => discard(gt("Could not delete the export"))}
            >
              <T>Delete</T>
            </Button>
          </>
        ) : (
          <Button
            size="sm"
            variant="outline"
            disabled={locked}
            onClick={() =>
              void run(
                () => dataTransfer.runAction(environmentId, { type: "start-export" }),
                gt("Could not start the export"),
              )
            }
          >
            {state?.status === "failed" ? <T>Try again</T> : <T context="verb">Export</T>}
          </Button>
        )
      }
    />
  );
}

function ImportRow({
  environment,
  label,
  disabled,
  state: reported,
  replacedAt,
}: RowProps & {
  readonly state: DataImportState | undefined;
  readonly replacedAt: string | null;
}) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const { environmentId } = environment;
  const upload = useAtomValue(dataTransfer.uploadAtom(environmentId));
  // Offline, the server hears of a cancelled upload only after a reconnect.
  const state: DataImportState | undefined =
    upload === "cancelling" ? { status: "idle" } : reported;
  const { pending, run } = useTransferAction();
  const fileInput = useRef<HTMLInputElement>(null);
  // Set once this window has sent a file, so the review of that file opens by itself.
  const [reviewing, setReviewing] = useState(false);
  // Reset during render, so a file sent from elsewhere after this one cannot open it.
  if (reviewing && (state?.status === "idle" || state?.status === "failed")) setReviewing(false);
  const [folders, setFolders] = useState<ChosenFolders>({});
  const locked = disabled || pending;

  const send = async (file: File) => {
    setReviewing(await uploadDataImport({ environmentId, label }, file));
  };
  const cancel = (failureTitle: string) => {
    setReviewing(false);
    void run(() => dataTransfer.cancelImport(environmentId), failureTitle);
  };
  const cancelButton = (variant: "outline" | "ghost", accessibleName: string) => (
    <Button
      size="sm"
      variant={variant}
      aria-label={accessibleName}
      disabled={pending || (disabled && upload !== "sending")}
      onClick={() => cancel(gt("Could not cancel"))}
    >
      <T>Cancel</T>
    </Button>
  );

  const renderStatus = () => {
    switch (state?.status) {
      case "uploading": {
        const percent = Math.floor((state.receivedBytes / state.sizeBytes) * 100);
        return (
          <TransferProgress label={gt("Import progress")} percent={percent}>
            {upload === "sending" || reviewing
              ? gt("Uploading, {percent}%. Keep this window open.", { percent })
              : gt(
                  "Uploading, {percent}%, but not from this window. If the upload has stopped, cancel it and choose the file again.",
                  { percent },
                )}
          </TransferProgress>
        );
      }
      case "preparing": {
        const percent = Math.floor(state.progress * 100);
        return (
          <TransferProgress label={gt("Import progress")} percent={percent}>
            {gt("Preparing, {percent}%", { percent })}
          </TransferProgress>
        );
      }
      case "review":
        return (
          <p className="text-foreground">
            <DataImportSummary review={state} />
          </p>
        );
      case "applying":
        return (
          <p role="status">
            {gt("Importing the data into {environment}.", { environment: label })}
          </p>
        );
      case "restarting":
        return (
          <p role="status">
            {gt("ZeroCode is restarting on {environment}. This can take a minute.", {
              environment: label,
            })}
          </p>
        );
      case "restart-needed":
        return (
          <p role="status" className="font-medium text-foreground">
            {gt("To finish, stop ZeroCode on {environment} and start it again.", {
              environment: label,
            })}
          </p>
        );
      case "failed":
        return <FailureReason>{state.reason}</FailureReason>;
      default:
        return null;
    }
  };

  const renderControl = () => {
    switch (state?.status) {
      case "uploading":
      case "preparing":
        return cancelButton("outline", gt("Cancel the import"));
      case "review":
        return (
          <>
            <Button
              size="sm"
              variant="outline"
              disabled={locked}
              onClick={() => setReviewing(true)}
            >
              <T>Continue</T>
            </Button>
            {cancelButton("ghost", gt("Cancel the import"))}
          </>
        );
      case "applying":
      case "restarting":
        return null;
      case "restart-needed":
        // Switching back waits here too.
        return cancelButton("outline", gt("Cancel the change"));
      default:
        return (
          <>
            <input
              ref={fileInput}
              hidden
              type="file"
              accept=".zst,.sqlite"
              aria-label={gt("Export file", { $context: "noun, the file to import" })}
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = "";
                if (file) void send(file);
              }}
            />
            <Button
              size="sm"
              variant="outline"
              disabled={locked || upload !== null}
              onClick={() => fileInput.current?.click()}
            >
              <T>Choose file</T>
            </Button>
            {state?.status === "failed" ? (
              <Button
                size="sm"
                variant="ghost"
                disabled={locked}
                onClick={() => cancel(gt("Could not dismiss the message"))}
              >
                <T>Dismiss</T>
              </Button>
            ) : null}
          </>
        );
    }
  };

  return (
    <>
      <SettingsRow
        {...setting("data-import")}
        description={gt(
          "Replaces the threads, projects, and settings on {environment} with those in an export file. Nothing changes until you confirm. Only import files you trust.",
          { environment: label },
        )}
        status={renderStatus()}
        control={renderControl()}
      />
      <DataImportReviewDialog
        open={reviewing}
        review={state?.status === "review" ? state : null}
        replacedAt={replacedAt}
        environment={environment}
        label={label}
        folders={folders}
        onFolderChange={(projectId: ProjectId, folder) =>
          setFolders((current) => ({ ...current, [projectId]: folder }))
        }
        onClose={() => setReviewing(false)}
      />
    </>
  );
}

function ConfirmedButton({
  label,
  ariaLabel,
  variant,
  confirmVariant = "default",
  disabled,
  title,
  description,
  onConfirm,
}: {
  readonly label: ReactNode;
  readonly ariaLabel?: string;
  readonly variant: "outline" | "ghost";
  readonly confirmVariant?: "default" | "destructive";
  readonly disabled: boolean;
  readonly title: ReactNode;
  readonly description: ReactNode;
  readonly onConfirm: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  return (
    <>
      <Button
        size="sm"
        variant={variant}
        aria-label={ariaLabel}
        disabled={disabled}
        onClick={() => setConfirming(true)}
      >
        {label}
      </Button>
      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{title}</AlertDialogTitle>
            <AlertDialogDescription>{description}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant={confirmVariant}
              onClick={() => {
                setConfirming(false);
                onConfirm();
              }}
            >
              {label}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}

function ReplacedDataRow({
  environment,
  label,
  disabled,
  replacedAt,
}: RowProps & { readonly replacedAt: string }) {
  const gt = useGT();
  const locale = useLocale();
  const { environmentId } = environment;
  const { pending, run } = useTransferAction();
  const locked = disabled || pending;
  return (
    <SettingsRow
      title={gt("Replaced data")}
      description={gt(
        "Replaced on {date}. You can switch {environment} back to it, or delete it to free disk space.",
        { date: formatTransferDay(replacedAt, locale), environment: label },
      )}
      control={
        <>
          <ConfirmedButton
            label={<T>Switch back</T>}
            variant="outline"
            disabled={locked}
            title={<T>Switch back to the replaced data?</T>}
            description={
              <T>
                ZeroCode restarts on <Var>{label}</Var> and running agents stop. The data there now
                is kept, so you can switch again.
              </T>
            }
            onConfirm={() =>
              void run(
                () => dataTransfer.switchData(environmentId, { type: "restore-previous" }),
                gt("Could not switch back"),
              )
            }
          />
          <ConfirmedButton
            label={<T>Delete</T>}
            ariaLabel={gt("Delete the replaced data")}
            variant="ghost"
            confirmVariant="destructive"
            disabled={locked}
            title={<T>Delete the replaced data?</T>}
            description={
              <T>
                This frees disk space on <Var>{label}</Var>, but you cannot switch back afterwards.
                This cannot be undone.
              </T>
            }
            onConfirm={() =>
              void run(
                () => dataTransfer.runAction(environmentId, { type: "delete-previous" }),
                gt("Could not delete the replaced data"),
              )
            }
          />
        </>
      }
    />
  );
}
