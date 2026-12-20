import type { EnvironmentProject } from "@zerocode/client-runtime/state/shell";
import type { ProjectId } from "@zerocode/contracts";
import { msg } from "gt-react-native";

import { scopedProjectKey } from "../../lib/scopedEntities";

export function leadingThreadProject(
  primary: EnvironmentProject | null | undefined,
  managedIds: readonly ProjectId[],
  projects: ReadonlyMap<string, EnvironmentProject> | undefined,
): EnvironmentProject | null {
  const first = managedIds[0];
  if (!primary?.isScratch || !first) return primary ?? null;
  return projects?.get(scopedProjectKey(primary.environmentId, first)) ?? null;
}

export function managedProjectCountMessage(count: number, primaryIsScratch = false) {
  return primaryIsScratch
    ? msg("{count, plural, one {{count} project} other {{count} projects}}", { count })
    : msg("{count, plural, one {+{count} project} other {+{count} projects}}", { count });
}
