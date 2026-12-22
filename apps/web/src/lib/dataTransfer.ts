import { createDataTransferClient } from "@zerocode/client-runtime/state/data-transfer";
import type { EnvironmentId } from "@zerocode/contracts";
import { msg } from "gt-react";

import { toastManager } from "../components/ui/toast";
import { m } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { serverEnvironment } from "../state/server";
import { environmentSession } from "../state/session";

/** Asks before the window closes, until the result is called. */
function confirmClosing(): () => void {
  const confirm = (event: BeforeUnloadEvent) => event.preventDefault();
  window.addEventListener("beforeunload", confirm);
  return () => window.removeEventListener("beforeunload", confirm);
}

export const dataTransfer = createDataTransferClient({
  registry: appAtomRegistry,
  server: serverEnvironment,
  connectionAtom: environmentSession.preparedConnectionValueAtom,
  post: (url, body: ArrayBuffer, signal) => fetch(url, { method: "POST", body, signal }),
  holdApp: confirmClosing,
  resolve: m,
});

/**
 * Sends an export file to an environment, whether or not its settings page stays open. Resolves
 * with false once it has told the user why that failed.
 */
export async function uploadDataImport(
  environment: { readonly environmentId: EnvironmentId; readonly label: string },
  file: File,
): Promise<boolean> {
  const failure = await dataTransfer.uploadImport(environment.environmentId, {
    sizeBytes: file.size,
    readChunk: (start, end) => file.slice(start, end).arrayBuffer(),
  });
  if (failure === null) return true;
  toastManager.add({
    type: "error",
    title: m(msg("Could not send the file to {environment}", { environment: environment.label })),
    description: failure,
  });
  return false;
}
