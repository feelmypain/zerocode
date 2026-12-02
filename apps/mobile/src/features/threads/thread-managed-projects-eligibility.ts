import type { EnvironmentThreadShell } from "@zerocode/client-runtime/state/shell";

export function canThreadManageProjects(
  thread: Pick<EnvironmentThreadShell, "lineage" | "ephemeral">,
): boolean {
  return thread.lineage.relationshipToParent !== "subagent" && thread.ephemeral !== true;
}
