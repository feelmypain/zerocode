import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { useCallback, useMemo } from "react";

import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";

const EMPTY_KEYS: ReadonlyArray<string> = [];
const EMPTY_KEY_SET: ReadonlySet<string> = new Set();

export function useCollapsedSuperProjects() {
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const storedKeys = AsyncResult.isSuccess(preferencesResult)
    ? (preferencesResult.value.collapsedSuperProjectThreadKeys ?? EMPTY_KEYS)
    : EMPTY_KEYS;
  const collapsedSuperProjectKeys = useMemo<ReadonlySet<string>>(
    () => (storedKeys.length === 0 ? EMPTY_KEY_SET : new Set(storedKeys)),
    [storedKeys],
  );

  // Transforms read optimistic state so rapid taps toggle deterministically.
  const toggleSuperProjectCollapsed = useCallback(
    (threadKey: string) => {
      void savePreferences({
        transform: (current) => {
          const existing = current.collapsedSuperProjectThreadKeys ?? EMPTY_KEYS;
          const next = existing.includes(threadKey)
            ? existing.filter((key) => key !== threadKey)
            : [...existing, threadKey];
          return { collapsedSuperProjectThreadKeys: next };
        },
      });
    },
    [savePreferences],
  );

  const setSuperProjectsCollapsed = useCallback(
    (threadKeys: readonly string[], collapsed: boolean) => {
      if (threadKeys.length === 0) return;
      void savePreferences({
        transform: (current) => {
          const existing = current.collapsedSuperProjectThreadKeys ?? EMPTY_KEYS;
          const targetSet = new Set(threadKeys);
          const existingSet = new Set(existing);
          const next = collapsed
            ? [...existing, ...[...targetSet].filter((key) => !existingSet.has(key))]
            : existing.filter((key) => !targetSet.has(key));
          return { collapsedSuperProjectThreadKeys: next };
        },
      });
    },
    [savePreferences],
  );

  return {
    collapsedSuperProjectKeys,
    toggleSuperProjectCollapsed,
    setSuperProjectsCollapsed,
  } as const;
}
