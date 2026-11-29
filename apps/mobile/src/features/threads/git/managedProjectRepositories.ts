import type { ThreadRepositorySection } from "@zerocode/client-runtime/state/thread-repositories";
import type { OrchestrationProjectShell } from "@zerocode/contracts";
import { normalizeProjectPathForComparison } from "@zerocode/shared/path";

export function managedProjectRepositorySections(input: {
  readonly managedProjects: ReadonlyArray<
    Pick<
      OrchestrationProjectShell,
      "id" | "title" | "workspaceRoot" | "repositoryIdentity" | "trackedFolders"
    >
  >;
  readonly threadCwd: string | null;
  readonly existingSections: ReadonlyArray<Pick<ThreadRepositorySection, "key" | "cwd">>;
}): ReadonlyArray<ThreadRepositorySection> {
  if (input.managedProjects.length === 0) return [];
  const seen = new Set<string>();
  const addSeen = (path: string | null | undefined) => {
    if (!path) return;
    const normalized = normalizeProjectPathForComparison(path);
    if (normalized.length > 0) seen.add(normalized);
  };
  addSeen(input.threadCwd);
  for (const section of input.existingSections) {
    addSeen(section.key);
    addSeen(section.cwd);
  }
  const sections: ThreadRepositorySection[] = [];
  const addCandidate = (path: string, name: string) => {
    const normalized = normalizeProjectPathForComparison(path);
    if (normalized.length === 0 || seen.has(normalized)) return;
    seen.add(normalized);
    sections.push({
      key: path,
      name,
      cwd: path,
      origin: "changed",
    });
  };
  for (const project of input.managedProjects) {
    const trackedFolders = project.trackedFolders ?? [];
    // A plain multi-repo folder has no repository of its own; surface its tracked repos directly.
    const skipPlainRoot = project.repositoryIdentity === null && trackedFolders.length > 0;
    if (!skipPlainRoot) {
      addCandidate(project.workspaceRoot, project.title);
    }
    for (const folder of trackedFolders) {
      addCandidate(folder.path, folder.name);
    }
  }
  return sections;
}
