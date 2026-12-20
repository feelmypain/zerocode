import {
  projectActionRequestDisplay,
  projectActionRequestHeadline,
  type ProjectActionRequestItem,
} from "@zerocode/client-runtime/project-action-request";
import { scopeProjectRef } from "@zerocode/client-runtime/environment";
import type {
  EnvironmentId,
  OrchestrationV2ProjectedTurnItem,
  ThreadId,
} from "@zerocode/contracts";
import { T, useGT, useMessages } from "gt-react";
import { CheckIcon, FolderPlusIcon, LayersIcon, MinusIcon, Trash2Icon } from "lucide-react";
import { useProject } from "~/state/entities";

import { Button } from "../ui/button";
import { WorkLogRow } from "./WorkLog";

export function ProjectActionRequestRow(props: {
  readonly environmentId: EnvironmentId;
  readonly item: ProjectActionRequestItem;
  readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
  readonly onOpenThread?: (targetThreadId: ThreadId) => void;
}) {
  const { item, onOpenThread } = props;
  const gt = useGT();
  const messages = useMessages();
  const primaryId = item.resultPrimaryProjectId ?? item.proposedPrimaryProjectId;
  const primary = useProject(primaryId ? scopeProjectRef(props.environmentId, primaryId) : null);
  const display = projectActionRequestDisplay(
    item,
    props.visibility,
    messages,
    primary?.isScratch ? primaryId : undefined,
  );
  const headline = projectActionRequestHeadline(item, messages);

  const PendingIcon =
    item.actionKind === "delete_project"
      ? Trash2Icon
      : item.actionKind === "organize_super_project"
        ? LayersIcon
        : FolderPlusIcon;

  const Icon =
    display.kind === "pending" || display.kind === "pending-elsewhere"
      ? PendingIcon
      : display.outcome === "approved"
        ? CheckIcon
        : MinusIcon;

  const statusLabel = display.kind === "pending" ? undefined : display.label;

  const openableResultThreadId =
    display.kind === "answered" &&
    display.outcome === "approved" &&
    item.actionKind === "organize_super_project" &&
    item.resultThreadId !== undefined &&
    item.resultThreadId !== item.threadId &&
    onOpenThread !== undefined
      ? item.resultThreadId
      : null;

  return (
    <WorkLogRow
      data-v2-item-type={item.type}
      icon={<Icon className="size-3.5 text-icon-muted" aria-hidden />}
      label={
        <span className="inline-flex flex-wrap items-center gap-1.5">
          <span>
            {headline}
            {statusLabel !== undefined ? ` · ${statusLabel}` : ""}
          </span>
          {display.kind === "pending" ? (
            <span className="text-muted-foreground">
              · <T>Waiting for confirmation</T>
            </span>
          ) : null}
          {openableResultThreadId !== null && onOpenThread !== undefined ? (
            <Button
              size="micro"
              variant="ghost"
              onClick={() => onOpenThread(openableResultThreadId)}
            >
              {gt("Open", { $context: "verb, opens a thread" })}
            </Button>
          ) : null}
        </span>
      }
    />
  );
}
