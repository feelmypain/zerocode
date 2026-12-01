import type {
  EnvironmentId,
  OrchestrationV2GetNativeChildWorkResult,
  OrchestrationV2NativeChildStep,
  OrchestrationV2NativeChildWork,
  ScopedThreadRef,
  ThreadId,
} from "@zerocode/contracts";
import { commandDisplayText } from "@zerocode/client-runtime/work-log/command-label";
import { toolCallLines } from "@zerocode/client-runtime/work-log/item-detail";
import { formatModelSlugName } from "@zerocode/shared/model";
import { classifyToolActivity, collectToolFilePaths } from "@zerocode/shared/toolActivity";
import {
  dynamicToolTitle,
  formatReadToolLabel,
  formatSearchToolLabel,
} from "@zerocode/shared/toolActivityCopy";
import { msg, T, useGT, useMessages } from "gt-react";
import { ListTreeIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import type { MessageResolver } from "../../i18n/messages";
import { orchestrationEnvironment } from "../../state/orchestration";
import { type EnvironmentQueryView, useEnvironmentQuery } from "../../state/query";
import ChatMarkdown from "../ChatMarkdown";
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

const STEP_TYPE_LABELS: Readonly<Record<string, string>> = {
  PLANNER_RESPONSE: msg("Assistant", { $context: "noun, an assistant response step" }),
  GENERIC: msg("Tool output"),
  SYSTEM_MESSAGE: msg("System", { $context: "noun, a system message step" }),
  USER_INPUT: msg("User message"),
  USER_MESSAGE: msg("User message"),
  VIEW_FILE: msg("Read file"),
  READ_FILE: msg("Read file"),
  CLIENT_VIEW_FILE: msg("Read file"),
  EDIT_FILE: msg("File change"),
  WRITE_FILE: msg("File change"),
  WRITE_TO_FILE: msg("File change"),
  REPLACE_FILE_CONTENT: msg("File change"),
  MULTI_REPLACE_FILE_CONTENT: msg("File change"),
  RUN_COMMAND: msg("Command", { $context: "noun, a shell command step" }),
  GREP_SEARCH: msg("Search", { $context: "noun, a code search step" }),
  FIND_BY_NAME: msg("Search", { $context: "noun, a file search step" }),
  LIST_DIR: msg("List directory"),
  SEARCH_WEB: msg("Web search"),
  READ_URL_CONTENT: msg("Web search"),
  ERROR: msg("Error", { $context: "noun, an error step" }),
};

const STEP_STATUS_LABELS: Readonly<Record<string, string>> = {
  PENDING: msg("Pending", { $context: "step status" }),
  RUNNING: msg("Running", { $context: "step status" }),
  WAITING: msg("Waiting", { $context: "step status" }),
  FAILED: msg("Failed", { $context: "step status" }),
  ERROR: msg("Error", { $context: "step status" }),
  CANCELLED: msg("Cancelled", { $context: "step status" }),
  INTERRUPTED: msg("Interrupted", { $context: "step status" }),
  STOPPED: msg("Stopped", { $context: "step status" }),
};

function humanizeToken(token: string): string {
  const words = token.toLowerCase().replaceAll("_", " ").trim();
  return words.length === 0 ? token : words.charAt(0).toUpperCase() + words.slice(1);
}

function stepTypeLabel(type: string, resolve: MessageResolver): string {
  const mapped = STEP_TYPE_LABELS[type.toUpperCase()];
  return mapped !== undefined ? resolve(mapped) : humanizeToken(type);
}

function stepStatusLabel(status: string, resolve: MessageResolver): string {
  const mapped = STEP_STATUS_LABELS[status.toUpperCase()];
  return mapped !== undefined ? resolve(mapped) : humanizeToken(status);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseToolCallInput(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

function plainScalarInput(parsed: unknown): string | undefined {
  if (typeof parsed !== "string") return undefined;
  const trimmed = parsed.trim();
  return trimmed.length > 0 && !trimmed.startsWith("{") && !trimmed.startsWith("[")
    ? trimmed
    : undefined;
}

function formatNativeChildToolCall(
  call: OrchestrationV2NativeChildStep["toolCalls"][number],
  resolve: MessageResolver,
) {
  const parsed = parseToolCallInput(call.input);
  const record = asRecord(parsed);
  const scalar = plainScalarInput(parsed);
  const action = classifyToolActivity({ data: { toolName: call.name } });
  const lines = toolCallLines({ args: parsed });

  let summary: string;
  if (action === "read") {
    const path = collectToolFilePaths(record)[0] ?? scalar;
    summary = formatReadToolLabel(path ?? "", 0, resolve);
  } else if (action === "search") {
    summary = formatSearchToolLabel({ input: record }, resolve) ?? humanizeToken(call.name);
  } else if (action === "command") {
    const toolSummary = asTrimmedString(record?.toolSummary);
    const command =
      asTrimmedString(record?.CommandLine) ?? asTrimmedString(record?.command) ?? scalar;
    summary = toolSummary ?? (command ? commandDisplayText(command) : resolve(msg("Ran command")));
  } else if (action === "file_change") {
    const path = collectToolFilePaths(record)[0] ?? scalar;
    summary = path ? `${humanizeToken(call.name)} ${path}` : humanizeToken(call.name);
  } else {
    summary = dynamicToolTitle(call.name, record, undefined, resolve) ?? humanizeToken(call.name);
  }

  return {
    summary,
    args: lines.args,
    argsText: lines.argsText,
  };
}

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
          <NativeChildWorkList
            query={query}
            threadRef={{ environmentId: props.environmentId, threadId: props.threadId }}
            emptyMessage={null}
          />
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
          threadRef={{ environmentId: props.environmentId, threadId: props.threadId }}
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
  readonly threadRef: ScopedThreadRef;
  readonly emptyMessage: ReactNode;
}) {
  const { query, threadRef, emptyMessage } = props;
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
        <NativeChild key={child.conversationId} child={child} threadRef={threadRef} />
      ))}
    </>
  );
}

function NativeChild(props: {
  readonly child: OrchestrationV2NativeChildWork;
  readonly threadRef: ScopedThreadRef;
}) {
  const { child, threadRef } = props;
  const gt = useGT();
  const role = child.role || gt("Subagent");
  const model =
    typeof child.model === "string" && child.model.trim().length > 0
      ? formatModelSlugName(child.model.trim())
      : null;
  return (
    <section aria-label={role} className="flex min-w-0 flex-col gap-2">
      <div className="flex flex-wrap items-baseline gap-2">
        <h3 className="text-sm font-medium text-foreground">{role}</h3>
        {model !== null ? <span className="text-xs text-muted-foreground">{model}</span> : null}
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
            <NativeChildStep key={step.index} step={step} threadRef={threadRef} />
          ))}
        </ol>
      )}
    </section>
  );
}

function NativeChildToolCall(props: {
  readonly call: OrchestrationV2NativeChildStep["toolCalls"][number];
}) {
  const messages = useMessages();
  const formatted = formatNativeChildToolCall(props.call, messages);
  const hasDetails = formatted.args !== null || formatted.argsText !== null;
  if (!hasDetails) {
    return (
      <div className="rounded-md border border-border/60 bg-muted/20 px-2.5 py-1.5 text-xs font-medium text-foreground">
        {formatted.summary}
      </div>
    );
  }
  return (
    <details className="rounded-md border border-border/60 bg-muted/20 px-2.5 py-1.5 text-xs">
      <summary className="cursor-pointer select-none font-medium text-foreground">
        {formatted.summary}
      </summary>
      {formatted.args ? (
        <div className="mt-1.5 space-y-0.5 font-mono text-2xs text-foreground/85">
          {formatted.args.map(([key, value]) => (
            <div key={key} className="whitespace-pre-wrap break-words">
              <span className="text-muted-foreground">{key} </span>
              {value}
            </div>
          ))}
        </div>
      ) : formatted.argsText ? (
        <pre className="mt-1.5 max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-2xs text-muted-foreground">
          {formatted.argsText}
        </pre>
      ) : null}
    </details>
  );
}

function NativeChildStep(props: {
  readonly step: OrchestrationV2NativeChildStep;
  readonly threadRef: ScopedThreadRef;
}) {
  const { step, threadRef } = props;
  const messages = useMessages();
  const thinking = step.thinking ?? null;
  const normalizedStatus = step.status?.toUpperCase() ?? null;
  const showStatus =
    step.status !== null && normalizedStatus !== "DONE" && normalizedStatus !== "COMPLETED";
  const seenToolCalls = new Map<string, number>();
  const keyedToolCalls = step.toolCalls.map((call) => {
    const signature = `${call.name}\u0000${call.input}`;
    const occurrence = (seenToolCalls.get(signature) ?? 0) + 1;
    seenToolCalls.set(signature, occurrence);
    return { key: `${signature}\u0000${occurrence}`, call };
  });
  return (
    <li className="flex min-w-0 flex-col gap-1.5">
      <span className="text-xs font-medium text-muted-foreground">
        {stepTypeLabel(step.type, messages)}
        {showStatus ? ` · ${stepStatusLabel(step.status!, messages)}` : ""}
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
      {keyedToolCalls.length === 0 ? null : (
        <div className="flex flex-col gap-1">
          {keyedToolCalls.map(({ key, call }) => (
            <NativeChildToolCall key={key} call={call} />
          ))}
        </div>
      )}
      {step.text !== null && step.text.trim().length > 0 ? (
        <div className="max-h-64 overflow-auto text-sm text-foreground">
          <ChatMarkdown text={step.text} cwd={undefined} threadRef={threadRef} lineBreaks />
        </div>
      ) : null}
    </li>
  );
}
