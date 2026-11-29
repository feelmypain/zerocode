import { T, Var } from "gt-react";
import { BanIcon, FolderIcon, LayersIcon, LogOutIcon } from "lucide-react";
import { createPortal } from "react-dom";

import { cn } from "~/lib/utils";
import { ProjectFavicon } from "../ProjectFavicon";
import { type SuperProjectDragHover, useSuperProjectDragState } from "./superProjectDrag";

function IneligibleReasonLabel(props: {
  readonly reason: Extract<SuperProjectDragHover, { readonly kind: "ineligible" }>["reason"];
}) {
  switch (props.reason) {
    case "different-environment":
      return <T>Different machine</T>;
    case "limit-reached":
      return <T>Project limit reached</T>;
    case "already-in-thread":
      return <T>Already in thread</T>;
    case "same-project":
      return <T>Same project</T>;
  }
}

function HoverActionSubtitle(props: { readonly hover: SuperProjectDragHover }) {
  const { hover } = props;
  switch (hover.kind) {
    case "merge-projects":
      return (
        <div className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-primary">
          <LayersIcon className="size-3.5 shrink-0" />
          <span className="truncate">
            <T>
              Merge with <Var>{hover.targetTitle}</Var>
            </T>
          </span>
        </div>
      );
    case "add-to-thread":
      return (
        <div className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-primary">
          <LayersIcon className="size-3.5 shrink-0" />
          <span className="truncate">
            {hover.createsSuperProject ? (
              <T>
                Create Super Project with <Var>{hover.targetTitle}</Var>
              </T>
            ) : (
              <T>
                Add to <Var>{hover.targetTitle}</Var>
              </T>
            )}
          </span>
        </div>
      );
    case "move-to-thread":
      return (
        <div className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-primary">
          <LayersIcon className="size-3.5 shrink-0" />
          <span className="truncate">
            <T>
              Move to <Var>{hover.targetTitle}</Var>
            </T>
          </span>
        </div>
      );
    case "remove-outside":
      return (
        <div className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-destructive">
          <LogOutIcon className="size-3.5 shrink-0" />
          <span className="truncate">
            <T>Drop to move out of Super Project</T>
          </span>
        </div>
      );
    case "inside-source":
      return (
        <div className="truncate text-xs text-muted-foreground">
          <T>Drag outside to remove</T>
        </div>
      );
    case "ineligible":
      return (
        <div className="flex min-w-0 items-center gap-1.5 text-xs text-warning">
          <BanIcon className="size-3.5 shrink-0" />
          <span className="truncate">
            <IneligibleReasonLabel reason={hover.reason} />
          </span>
        </div>
      );
    case "none":
      return (
        <div className="truncate text-xs text-muted-foreground">
          <T>Drop onto a project or thread</T>
        </div>
      );
  }
}

export function SuperProjectDragGhost() {
  const drag = useSuperProjectDragState();
  if (drag === null) {
    return null;
  }

  const title =
    drag.source.kind === "project" ? drag.source.displayName : drag.source.project.title;
  const iconProject =
    drag.source.kind === "project" ? (drag.source.memberProjects[0] ?? null) : drag.source.project;

  const isActionHover =
    drag.hover.kind === "merge-projects" ||
    drag.hover.kind === "add-to-thread" ||
    drag.hover.kind === "move-to-thread";

  return createPortal(
    <div
      data-testid="super-project-drag-ghost"
      aria-hidden="true"
      className={cn(
        "pointer-events-none fixed left-0 top-0 z-[150] flex max-w-72 flex-col gap-1 rounded-xl border bg-popover px-3 py-2 text-foreground shadow-lg",
        isActionHover && "border-primary/45",
        drag.hover.kind === "remove-outside" && "border-destructive/45",
        drag.hover.kind === "ineligible" && "border-warning/40 opacity-90",
      )}
      style={{ transform: `translate(${drag.x + 14}px, ${drag.y + 14}px)` }}
    >
      <div className="flex min-w-0 items-center gap-2 text-sm font-medium">
        {iconProject ? (
          <ProjectFavicon project={iconProject} className="size-4 shrink-0" />
        ) : (
          <FolderIcon className="size-4 shrink-0 text-muted-foreground" />
        )}
        <span className="truncate">{title}</span>
      </div>
      <HoverActionSubtitle hover={drag.hover} />
    </div>,
    document.body,
  );
}
