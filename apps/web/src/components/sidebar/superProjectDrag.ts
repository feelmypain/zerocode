import { useSyncExternalStore } from "react";

import type { SuperProjectDragSource } from "./superProjectDrag.logic";

export const SUPER_PROJECT_DROP_KIND_ATTR = "data-super-project-drop-kind";
export const SUPER_PROJECT_DROP_ID_ATTR = "data-super-project-drop-id";
export const SUPER_PROJECT_CONTAINER_ATTR = "data-super-project-container";
const SUPER_PROJECT_DROP_OVER_ATTR = "data-super-project-drop-over";
const SUPER_PROJECT_SOURCE_DETACHING_ATTR = "data-super-project-detaching";

export type SuperProjectDropKind = "project-folder" | "thread";
export type SuperProjectDropOverKind = "merge" | "add" | "move";

export type SuperProjectDragHover =
  | {
      readonly kind: "merge-projects";
      readonly targetProjectKey: string;
      readonly targetTitle: string;
    }
  | {
      readonly kind: "add-to-thread";
      readonly targetThreadKey: string;
      readonly targetTitle: string;
      readonly createsSuperProject: boolean;
    }
  | {
      readonly kind: "move-to-thread";
      readonly targetThreadKey: string;
      readonly targetTitle: string;
    }
  | { readonly kind: "remove-outside"; readonly sourceThreadKey: string }
  | { readonly kind: "inside-source"; readonly sourceThreadKey: string }
  | {
      readonly kind: "ineligible";
      readonly reason:
        | "different-environment"
        | "limit-reached"
        | "already-in-thread"
        | "same-project";
    }
  | { readonly kind: "none" };

export interface SuperProjectDragState {
  readonly x: number;
  readonly y: number;
  readonly source: SuperProjectDragSource;
  readonly hover: SuperProjectDragHover;
}

export interface SuperProjectDropElementMatch {
  readonly kind: SuperProjectDropKind;
  readonly id: string;
  readonly element: HTMLElement;
}

const CONTAINER_HIT_TOLERANCE_PX = 6;

let dragState: SuperProjectDragState | null = null;
const listeners = new Set<() => void>();

let overTarget: HTMLElement | null = null;
let overTargetValue: SuperProjectDropOverKind | null = null;
let detachingThreadKey: string | null = null;
let detachingElements: HTMLElement[] = [];

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getServerSnapshot(): null {
  return null;
}

function setDragState(next: SuperProjectDragState | null): void {
  if (dragState === next) {
    return;
  }
  dragState = next;
  for (const listener of listeners) {
    listener();
  }
}

function findSuperProjectContainers(threadKey: string): HTMLElement[] {
  if (typeof document === "undefined") {
    return [];
  }
  const matches: HTMLElement[] = [];
  for (const element of document.querySelectorAll<HTMLElement>(
    `[${SUPER_PROJECT_CONTAINER_ATTR}]`,
  )) {
    if (element.getAttribute(SUPER_PROJECT_CONTAINER_ATTR) === threadKey) {
      matches.push(element);
    }
  }
  return matches;
}

function resolveDropOverValue(hover: SuperProjectDragHover): SuperProjectDropOverKind | null {
  switch (hover.kind) {
    case "merge-projects":
      return "merge";
    case "add-to-thread":
      return "add";
    case "move-to-thread":
      return "move";
    default:
      return null;
  }
}

function resolveDetachingThreadKey(state: SuperProjectDragState): string | null {
  if (state.hover.kind === "remove-outside") {
    return state.hover.sourceThreadKey;
  }
  if (state.hover.kind === "move-to-thread" && state.source.kind === "super-project-member") {
    return state.source.sourceThreadKey;
  }
  return null;
}

function clearOverTarget(): void {
  if (overTarget !== null) {
    overTarget.removeAttribute(SUPER_PROJECT_DROP_OVER_ATTR);
    overTarget = null;
    overTargetValue = null;
  }
}

function syncOverTarget(
  targetElement: HTMLElement | null | undefined,
  dropOverValue: SuperProjectDropOverKind | null,
): void {
  if (!targetElement || dropOverValue === null) {
    clearOverTarget();
    return;
  }
  if (overTarget !== targetElement) {
    overTarget?.removeAttribute(SUPER_PROJECT_DROP_OVER_ATTR);
    overTarget = targetElement;
    overTargetValue = null;
  }
  if (overTargetValue !== dropOverValue) {
    targetElement.setAttribute(SUPER_PROJECT_DROP_OVER_ATTR, dropOverValue);
    overTargetValue = dropOverValue;
  }
}

function clearDetachingAttributes(): void {
  for (const element of detachingElements) {
    element.removeAttribute(SUPER_PROJECT_SOURCE_DETACHING_ATTR);
  }
  detachingElements = [];
  detachingThreadKey = null;
}

function syncDetachingAttribute(nextDetachingKey: string | null): void {
  if (nextDetachingKey === null) {
    if (detachingThreadKey !== null || detachingElements.length > 0) {
      clearDetachingAttributes();
    }
    return;
  }
  if (
    detachingThreadKey === nextDetachingKey &&
    detachingElements.length > 0 &&
    detachingElements.every((element) => element.isConnected)
  ) {
    return;
  }
  clearDetachingAttributes();
  detachingThreadKey = nextDetachingKey;
  const containers = findSuperProjectContainers(nextDetachingKey);
  for (const container of containers) {
    container.setAttribute(SUPER_PROJECT_SOURCE_DETACHING_ATTR, "true");
  }
  detachingElements = containers;
}

function readSuperProjectDragState(): SuperProjectDragState | null {
  return dragState;
}

export function useSuperProjectDragState(): SuperProjectDragState | null {
  return useSyncExternalStore(subscribe, readSuperProjectDragState, getServerSnapshot);
}

export function findSuperProjectDropElement(point: {
  readonly x: number;
  readonly y: number;
}): SuperProjectDropElementMatch | null {
  if (typeof document === "undefined") {
    return null;
  }
  const element =
    document
      .elementFromPoint(point.x, point.y)
      ?.closest<HTMLElement>(`[${SUPER_PROJECT_DROP_KIND_ATTR}]`) ?? null;
  if (element === null) {
    return null;
  }
  const kind = element.getAttribute(SUPER_PROJECT_DROP_KIND_ATTR);
  const id = element.getAttribute(SUPER_PROJECT_DROP_ID_ATTR);
  if ((kind !== "project-folder" && kind !== "thread") || !id) {
    return null;
  }
  return { kind, id, element };
}

export function isPointInsideSuperProjectContainer(
  point: { readonly x: number; readonly y: number },
  threadKey: string,
): boolean {
  if (typeof document === "undefined") {
    return false;
  }
  const hitContainer = document
    .elementFromPoint(point.x, point.y)
    ?.closest<HTMLElement>(`[${SUPER_PROJECT_CONTAINER_ATTR}]`);
  if (hitContainer?.getAttribute(SUPER_PROJECT_CONTAINER_ATTR) === threadKey) {
    return true;
  }
  // Fall back to bounding rects with a small margin so pointer jitter near the border does not flicker.
  for (const container of findSuperProjectContainers(threadKey)) {
    const rect = container.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      continue;
    }
    if (
      point.x >= rect.left - CONTAINER_HIT_TOLERANCE_PX &&
      point.x <= rect.right + CONTAINER_HIT_TOLERANCE_PX &&
      point.y >= rect.top - CONTAINER_HIT_TOLERANCE_PX &&
      point.y <= rect.bottom + CONTAINER_HIT_TOLERANCE_PX
    ) {
      return true;
    }
  }
  return false;
}

export function updateSuperProjectDrag(
  next: SuperProjectDragState,
  targetElement?: HTMLElement | null,
): void {
  syncOverTarget(targetElement, resolveDropOverValue(next.hover));
  syncDetachingAttribute(resolveDetachingThreadKey(next));
  setDragState(next);
}

export function endSuperProjectDrag(): void {
  clearOverTarget();
  clearDetachingAttributes();
  setDragState(null);
}
