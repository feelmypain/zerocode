import type {
  EnvironmentId,
  OrchestrationV2GetNativeChildWorkResult,
  OrchestrationV2NativeChildStep,
  OrchestrationV2NativeChildWork,
  ThreadId,
} from "@zerocode/contracts";
import { T, useGT } from "gt-react";
import { ListTreeIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { orchestrationEnvironment } from "../../state/orchestration";
import { type EnvironmentQueryView, useEnvironmentQuery } from "../../state/query";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";

const stepLabel = (type: string) => {
  const words = type.toLowerCase().replaceAll("_", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
};

function useNativeChildWorkQuery(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  return useEnvironmentQuery<OrchestrationV2GetNativeChildWorkResult, unknown>(
    orchestrationEnvironment.nativeChildWork({
      environmentId: props.environmentId,
      input: { threadId: props.threadId },
    }),
  );
}

/** Read-only view of what a provider-native subagent's children did. Loads only while open. */
export function NativeChildWorkDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <Button size="sm" variant="ghost" onClick={() => setOpen(true)}>
        <ListTreeIcon />
        <span className="@max-[420px]/composer-surface:sr-only">
          <T>Subagent work</T>
        </span>
      </Button>
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            <T>Subagent work</T>
          </DialogTitle>
          <DialogDescription>
            <T>Read only. These subagents cannot take messages.</T>
          </DialogDescription>
        </DialogHeader>
        {open ? <NativeChildWorkContent {...props} /> : null}
      </DialogPopup>
    </Dialog>
  );
}

/**
 * Inline read-only history for legacy Antigravity provider-native subagents whose
 * turn items only recorded the initial user prompt.
 */
export function NativeChildWorkInlineHistory(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const query = useNativeChildWorkQuery(props);
  const children = query.data?.children;
  if (query.error === null && children !== undefined && children.length === 0) {
    return null;
  }
  return (
    <section className="mx-auto w-full max-w-(--chat-content-max-width) px-3 pb-4 sm:px-5">
      <div className="flex flex-col gap-3 rounded-lg border border-border/70 bg-muted/20 p-3 sm:p-4">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
            <ListTreeIcon className="size-3.5" />
            <span>
              <T>Subagent work</T>
            </span>
          </div>
          <Button size="sm" variant="outline" disabled={query.isPending} onClick={query.refresh}>
            <T>Refresh</T>
          </Button>
        </div>
        <div className="flex flex-col gap-4">
          <NativeChildWorkList query={query} emptyMessage={null} />
        </div>
      </div>
    </section>
  );
}

function NativeChildWorkContent(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const query = useNativeChildWorkQuery(props);
  return (
    <>
      <DialogPanel>
        <NativeChildWorkList
          query={query}
          emptyMessage={
            <p className="text-sm text-muted-foreground">
              <T>The provider has no record of which subagents this call started.</T>
            </p>
          }
        />
      </DialogPanel>
      <DialogFooter variant="bare">
        <Button size="sm" variant="outline" disabled={query.isPending} onClick={query.refresh}>
          <T>Refresh</T>
        </Button>
      </DialogFooter>
    </>
  );
}

function NativeChildWorkList(props: {
  readonly query: EnvironmentQueryView<OrchestrationV2GetNativeChildWorkResult, unknown>;
  readonly emptyMessage: ReactNode;
}) {
  const { query, emptyMessage } = props;
  const children = query.data?.children;
  if (query.error !== null) {
    return <p className="text-sm text-destructive-foreground">{query.error}</p>;
  }
  if (children === undefined) {
    return (
      <p className="text-sm text-muted-foreground">
        <T>Loading…</T>
      </p>
    );
  }
  if (children.length === 0) {
    return emptyMessage;
  }
  return (
    <>
      {children.map((child) => (
        <NativeChild key={child.conversationId} child={child} />
      ))}
    </>
  );
}

function NativeChild(props: { readonly child: OrchestrationV2NativeChildWork }) {
  const { child } = props;
  const gt = useGT();
  const role = child.role || gt("Subagent");
  const model = child.model ?? null;
  return (
    <section aria-label={role} className="flex min-w-0 flex-col gap-2">
      <div className="flex flex-wrap items-baseline gap-2">
        <h3 className="text-sm font-medium text-foreground">{role}</h3>
        {typeof model === "string" && model.trim().length > 0 ? (
          <span className="text-xs text-muted-foreground">{model}</span>
        ) : null}
      </div>
      <p className="whitespace-pre-wrap break-words text-sm text-muted-foreground">
        {child.prompt}
      </p>
      {child.truncated ? (
        <p className="text-xs text-muted-foreground">
          <T>Earlier steps are not shown.</T>
        </p>
      ) : null}
      {child.steps === null ? (
        <p className="text-xs text-muted-foreground">
          <T>No transcript yet.</T>
        </p>
      ) : (
        <ol className="m-0 flex list-none flex-col gap-2 border-s ps-3">
          {child.steps.map((step) => (
            <NativeChildStep key={step.index} step={step} />
          ))}
        </ol>
      )}
    </section>
  );
}

function NativeChildStep(props: { readonly step: OrchestrationV2NativeChildStep }) {
  const { step } = props;
  const thinking = step.thinking ?? null;
  return (
    <li className="flex min-w-0 flex-col gap-1">
      <span className="text-xs font-medium text-muted-foreground">
        {stepLabel(step.type)}
        {step.status !== null && step.status !== "DONE" ? ` · ${stepLabel(step.status)}` : ""}
      </span>
      {typeof thinking === "string" && thinking.trim().length > 0 ? (
        <details className="rounded-md border border-border/60 bg-muted/30 px-2.5 py-1.5 text-xs">
          <summary className="cursor-pointer select-none font-medium text-muted-foreground">
            <T>Thinking</T>
          </summary>
          <pre className="mt-1.5 max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-xs text-muted-foreground">
            {thinking}
          </pre>
        </details>
      ) : null}
      {step.toolCalls.length === 0 ? null : (
        <code className="whitespace-pre-wrap break-all text-xs text-foreground">
          {step.toolCalls.map((call) => `${call.name} ${call.input}`).join("\n")}
        </code>
      )}
      {step.text === null ? null : (
        <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words font-mono text-xs text-foreground">
          {step.text}
        </pre>
      )}
    </li>
  );
}
