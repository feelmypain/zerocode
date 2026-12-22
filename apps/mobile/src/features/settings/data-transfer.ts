import { errorDisplayMessage } from "@zerocode/client-runtime/errors";
import { createDataTransferClient } from "@zerocode/client-runtime/state/data-transfer";
import type { EnvironmentId, ProjectId } from "@zerocode/contracts";
import { Atom } from "effect/reactivity";
import { fetch } from "expo/fetch";
import { getDocumentAsync } from "expo-document-picker";
import { File, FileMode } from "expo-file-system";
import { msg } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { m } from "../../i18n/messages";
import { deleteSharedCopies, downloadAndShareAttachment } from "../../lib/attachmentDownload";
import { beginForegroundHandoff } from "../../lib/foreground-handoff";
import { keepScreenAwake } from "../../lib/keepScreenAwake";
import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";

interface TransferEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

interface ChosenFolder {
  readonly path: string;
  /** The machine was asked and has no such folder. */
  readonly missing: boolean;
}

/** The folders picked in the review of an import instead of the suggested ones. */
export const chosenFoldersAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make<Readonly<Record<ProjectId, ChosenFolder>>>({}).pipe(
    Atom.keepAlive,
    Atom.withLabel(`mobile:data-import-folders:${environmentId}`),
  ),
);

/** Keeps the phone awake, and the app from restarting for an update, until the result is called. */
function holdApp(): () => void {
  const endHandoff = beginForegroundHandoff();
  const letSleep = keepScreenAwake(`data-transfer:${uuidv4()}`);
  return () => {
    endHandoff();
    letSleep();
  };
}

export const dataTransfer = createDataTransferClient({
  registry: appAtomRegistry,
  server: serverEnvironment,
  connectionAtom: environmentSession.preparedConnectionValueAtom,
  post: (url, body: Uint8Array<ArrayBuffer>, signal) =>
    fetch(url, {
      method: "POST",
      // iOS would label the bytes as a web form.
      headers: { "Content-Type": "application/octet-stream" },
      body,
      signal,
    }),
  holdApp,
  resolve: m,
});

/** Downloads a finished export and opens the share sheet. Resolves with why that failed, or null. */
export async function shareDataExport(
  url: string,
  fileName: string,
  signal: AbortSignal,
): Promise<string | null> {
  const release = holdApp();
  try {
    await downloadAndShareAttachment({
      url,
      attachment: { name: fileName, mimeType: "application/octet-stream" },
      signal,
      failureMessage: m(msg("Could not download the export. Check the connection and try again.")),
    });
    return null;
  } catch (error) {
    if (signal.aborted) return null;
    return errorDisplayMessage(error, m) ?? m(msg("An error occurred."));
  } finally {
    release();
  }
}

/** Deletes a finished export here and on its server. Resolves with why that failed, or null. */
export async function deleteDataExport(
  environmentId: EnvironmentId,
  fileName: string,
): Promise<string | null> {
  await deleteSharedCopies(fileName);
  return dataTransfer.runAction(environmentId, { type: "discard-export" });
}

/** Sends a picked copy of an export file, whether or not its settings page stays open. */
async function uploadDataImport({ environmentId, label }: TransferEnvironment, file: File) {
  const failure = await dataTransfer.uploadImport(environmentId, {
    sizeBytes: file.size,
    readChunk: async (start, end) => {
      const handle = file.open(FileMode.ReadOnly);
      try {
        handle.offset = start;
        return await handle.readBytes(end - start);
      } finally {
        handle.close();
      }
    },
  });
  if (failure !== null) {
    Dialog.alert(
      m(msg("Could not send the file to {environment}", { environment: label })),
      failure,
    );
  }
  if (file.exists) file.delete();
}

/** Lets the user pick an export file and starts sending it. Resolves with why that failed, or null. */
export async function chooseDataImport(environment: TransferEnvironment): Promise<string | null> {
  const endHandoff = beginForegroundHandoff();
  try {
    const picked = await getDocumentAsync({ copyToCacheDirectory: true });
    const [asset] = picked.assets ?? [];
    if (asset) void uploadDataImport(environment, new File(asset.uri));
    return null;
  } catch (error) {
    return errorDisplayMessage(error, m) ?? m(msg("Could not open the file picker."));
  } finally {
    endHandoff();
  }
}
