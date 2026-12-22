import { createEnvironmentServerConfigsAtom } from "@zerocode/client-runtime/state/shell";
import type { EnvironmentId } from "@zerocode/contracts";

import { environmentCatalog } from "../connection/catalog";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentSession } from "./session";

// Not the configs the app shows: those can be saved ones from before the data was replaced.
const connectedConfigsAtom = createEnvironmentServerConfigsAtom({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  serverConfigValueAtom: environmentSession.initialConfigValueAtom,
});

/**
 * Reloads the window when an environment comes back with other data. All that the window holds,
 * the desktop app's own preferences included, belongs to the data that was replaced.
 */
export function startReplacedDataReloads(): () => void {
  const known = new Map<EnvironmentId, string | undefined>();
  return appAtomRegistry.subscribe(
    connectedConfigsAtom,
    (configs) => {
      for (const [environmentId, { environment }] of configs) {
        const replacedAt = environment.dataReplacedAt;
        const isNew = known.has(environmentId) && known.get(environmentId) !== replacedAt;
        known.set(environmentId, replacedAt);
        if (isNew && replacedAt !== undefined) window.location.reload();
      }
    },
    { immediate: true },
  );
}
