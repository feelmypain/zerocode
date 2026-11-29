import type { ProjectId, ScopedThreadRef } from "@zerocode/contracts";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "~/rpc/atomRegistry";

/**
 * Which thread has the manage-projects dialog open. Hosted at the app root so sidebar, header,
 * command palette, and thread-details triggers all survive route changes and menu dismissal.
 */
export const manageProjectsDialogThreadAtom = Atom.make<ScopedThreadRef | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("threads:manage-projects-dialog-thread"),
);

export function openManageProjectsDialog(threadRef: ScopedThreadRef): void {
  appAtomRegistry.set(manageProjectsDialogThreadAtom, threadRef);
}

export type SuperProjectDissolveStep = "keep-or-delete" | "delete-disposition";

export interface SuperProjectDissolveRequest {
  readonly threadRef: ScopedThreadRef;
  readonly removedProjectIds: ReadonlyArray<ProjectId>;
  readonly remainingProjectId: ProjectId;
  readonly removingPrimary: boolean;
  readonly initialStep: SuperProjectDissolveStep;
  /** Optional follow-up after the source Super Project removal succeeds (e.g., attaching moved project to another target). */
  readonly onRemoved?: (() => void) | undefined;
}

export const superProjectDissolvePromptAtom = Atom.make<SuperProjectDissolveRequest | null>(
  null,
).pipe(Atom.keepAlive, Atom.withLabel("threads:super-project-dissolve-prompt"));

export function openSuperProjectDissolveDialog(request: SuperProjectDissolveRequest): void {
  appAtomRegistry.set(superProjectDissolvePromptAtom, request);
}

export function closeSuperProjectDissolveDialog(): void {
  appAtomRegistry.set(superProjectDissolvePromptAtom, null);
}

export function formatShortWorkspacePath(workspaceRoot: string): string {
  const normalized = workspaceRoot.replaceAll("\\", "/").replace(/\/+$/, "");
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length <= 2) return normalized || workspaceRoot;
  return `…/${parts.slice(-2).join("/")}`;
}
