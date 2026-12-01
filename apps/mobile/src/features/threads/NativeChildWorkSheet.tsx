import type {
  EnvironmentId,
  OrchestrationV2GetNativeChildWorkResult,
  OrchestrationV2NativeChildStep,
  OrchestrationV2NativeChildWork,
  ThreadId,
} from "@zerocode/contracts";
import { formatModelSlugName } from "@zerocode/shared/model";
import { classifyToolActivity, collectToolFilePaths } from "@zerocode/shared/toolActivity";
import {
  dynamicToolTitle,
  formatReadToolLabel,
  formatSearchToolLabel,
} from "@zerocode/shared/toolActivityCopy";
import { msg, T, useGT, useMessages } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Sheet } from "../../components/ui/Sheet";
import { m, type MessageResolver } from "../../i18n/messages";
import type { ThreadFeedEntry } from "../../lib/threadActivity";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";

export function shouldShowInlineAntigravityHistory(input: {
  readonly isDraft: boolean;
  readonly contentReady: boolean;
  readonly isProviderSubagent: boolean;
  readonly providerDriver: string | undefined;
  readonly hasServerDetail: boolean;
  readonly feed: ReadonlyArray<ThreadFeedEntry>;
}): boolean {
  return (
    !input.isDraft &&
    input.contentReady &&
    input.isProviderSubagent &&
    input.providerDriver === "antigravity" &&
    input.hasServerDetail &&
    input.feed.every((entry) => entry.type === "message" && entry.message.role === "user")
  );
}

const PRIMARY_TOOL_INPUT_KEYS = [
  "toolSummary",
  "CommandLine",
  "command",
  "cmd",
  "Path",
  "path",
  "file_path",
  "AbsolutePath",
  "TargetFile",
  "query",
  "Query",
  "pattern",
  "Pattern",
  "url",
  "Url",
  "Title",
  "title",
  "Description",
  "description",
  "Role",
  "role",
  "Message",
  "message",
] as const;

const TOOL_DETAIL_MAX_CHARS = 180;

function capitalizeWords(raw: string): string {
  const words = raw.toLowerCase().replaceAll("_", " ").trim();
  return words.length === 0 ? raw : words.charAt(0).toUpperCase() + words.slice(1);
}

function normalizeStepType(type: string): string {
  return type
    .trim()
    .toUpperCase()
    .replace(/^CORTEX_STEP_TYPE_/, "");
}

export function formatNativeChildStepLabel(
  step: Pick<OrchestrationV2NativeChildStep, "type" | "text" | "thinking" | "toolCalls">,
  resolve: MessageResolver = m,
): string {
  const normalized = normalizeStepType(step.type);
  switch (normalized) {
    case "PLANNER_RESPONSE": {
      if (step.text?.trim()) {
        return resolve(msg("Response", { $context: "subagent transcript step label" }));
      }
      if (step.toolCalls.length > 0) {
        return step.toolCalls.length === 1 ? resolve(msg("Tool call")) : resolve(msg("Tool calls"));
      }
      if (step.thinking?.trim()) {
        return resolve(msg("Thinking"));
      }
      return resolve(msg("Response", { $context: "subagent transcript step label" }));
    }
    case "GENERIC":
      return resolve(msg("Tool result"));
    case "SYSTEM_MESSAGE":
      return resolve(msg("System", { $context: "subagent transcript step label" }));
    case "USER_INPUT":
      return resolve(msg("Prompt", { $context: "subagent transcript step label" }));
    case "INVOKE_SUBAGENT":
      return resolve(msg("Subagent"));
    default:
      return capitalizeWords(normalized);
  }
}

export function formatNativeChildStepStatus(
  status: string | null,
  resolve: MessageResolver = m,
): string | null {
  if (status === null) return null;
  const normalized = status
    .trim()
    .toUpperCase()
    .replace(/^CORTEX_STEP_STATUS_/, "");
  if (normalized === "" || normalized === "DONE" || normalized === "COMPLETED") {
    return null;
  }
  switch (normalized) {
    case "RUNNING":
    case "IN_PROGRESS":
      return resolve(msg("Running", { $context: "subagent step status" }));
    case "ERROR":
    case "FAILED":
      return resolve(msg("Failed"));
    case "CANCELLED":
    case "CANCELED":
      return resolve(msg("Cancelled", { $context: "subagent step status" }));
    case "PENDING":
    case "WAITING":
      return resolve(msg("Pending", { $context: "subagent step status" }));
    default:
      return capitalizeWords(normalized);
  }
}

function humanizeToolName(name: string): string {
  const cleaned = name
    .trim()
    .replace(/^default_api:/, "")
    .replace(/^mcp_zerocode_/, "")
    .replace(/^mcp_/, "")
    .replace(/[._/-]+/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .trim();
  if (cleaned.length === 0) return name;
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1).toLowerCase();
}

function compactDetail(value: string): string {
  const collapsed = value.replace(/\s+/g, " ").trim();
  return collapsed.length > TOOL_DETAIL_MAX_CHARS
    ? `${collapsed.slice(0, TOOL_DETAIL_MAX_CHARS - 1)}…`
    : collapsed;
}

function parseToolCallInput(input: string): unknown {
  const trimmed = input.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

function summarizeParsedToolInput(parsed: unknown, rawInput: string): string | null {
  if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
    const record = parsed as Record<string, unknown>;
    for (const key of PRIMARY_TOOL_INPUT_KEYS) {
      const value = record[key];
      if (typeof value === "string" && value.trim().length > 0) {
        return compactDetail(value);
      }
    }
    const pairs = Object.entries(record).flatMap(([key, value]) => {
      if (value === undefined || value === null || value === "") return [];
      if (typeof value === "string") return [`${key}: ${value}`];
      if (typeof value === "number" || typeof value === "boolean")
        return [`${key}: ${String(value)}`];
      return [];
    });
    return pairs.length > 0 ? compactDetail(pairs.slice(0, 3).join(" · ")) : null;
  }
  if (typeof parsed === "string" && parsed.trim().length > 0) {
    return compactDetail(parsed);
  }
  const trimmed = rawInput.trim();
  if (trimmed.length === 0 || trimmed === "{}" || trimmed === "[]") {
    return null;
  }
  return compactDetail(trimmed);
}

export function formatNativeChildToolCall(
  call: OrchestrationV2NativeChildStep["toolCalls"][number],
  resolve: MessageResolver = m,
): { readonly title: string; readonly detail: string | null } {
  const parsed = parseToolCallInput(call.input);
  const inputForClassifier = parsed ?? call.input;
  const classified = classifyToolActivity({
    itemType: "dynamic_tool_call",
    data: { toolName: call.name, input: inputForClassifier },
  });
  if (classified === "read") {
    const [path] = collectToolFilePaths({ input: inputForClassifier });
    const targetPath = path ?? (parsed === undefined ? call.input.trim() : "");
    if (targetPath) {
      return { title: formatReadToolLabel(targetPath, 0, resolve), detail: null };
    }
  }
  if (classified === "search") {
    const searchLabel = formatSearchToolLabel(
      { input: inputForClassifier } as Record<string, unknown>,
      resolve,
    );
    if (searchLabel) {
      return { title: searchLabel, detail: null };
    }
  }
  const dynamicTitle = dynamicToolTitle(call.name, inputForClassifier, undefined, resolve);
  const title = dynamicTitle ?? humanizeToolName(call.name);
  const detail = summarizeParsedToolInput(parsed, call.input);
  return {
    title,
    detail: detail !== null && detail !== title ? detail : null,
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

/** Read-only view of what a provider-native subagent's children did. Mount only while open. */
export function NativeChildWorkSheet(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const query = useNativeChildWorkQuery(props);
  return (
    <Sheet title={gt("Subagent work")} onClose={props.onClose}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{
          gap: 16,
          paddingHorizontal: 20,
          paddingTop: 12,
          paddingBottom: Math.max(20, insets.bottom),
        }}
      >
        <Text className="font-sans text-xs text-foreground-secondary">
          <T>Read only. These subagents cannot take messages.</T>
        </Text>
        <NativeChildWorkList
          query={query}
          emptyMessage={
            <Text className="font-sans text-sm text-foreground-secondary">
              <T>The provider has no record of which subagents this call started.</T>
            </Text>
          }
        />
        <View className="flex-row justify-end">
          <Button
            label={gt("Refresh")}
            tone="secondary"
            disabled={query.isPending}
            onPress={query.refresh}
          />
        </View>
      </ScrollView>
    </Sheet>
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
  const gt = useGT();
  const query = useNativeChildWorkQuery(props);
  const children = query.data?.children;
  if (query.error === null && children !== undefined && children.length === 0) {
    return null;
  }
  return (
    <View className="my-2 gap-3 rounded-2xl border border-border bg-card p-3.5">
      <View className="flex-row items-center justify-between gap-2">
        <Text className="font-zerocode-medium text-xs text-foreground-secondary">
          <T>Subagent work</T>
        </Text>
        <Button
          label={gt("Refresh")}
          size="compact"
          tone="secondary"
          disabled={query.isPending}
          onPress={query.refresh}
        />
      </View>
      <View className="gap-4">
        <NativeChildWorkList query={query} emptyMessage={null} />
      </View>
    </View>
  );
}

function NativeChildWorkList(props: {
  readonly query: ReturnType<typeof useNativeChildWorkQuery>;
  readonly emptyMessage: ReactNode;
}) {
  const { query, emptyMessage } = props;
  const children = query.data?.children;
  if (query.error !== null) {
    return (
      <Text selectable className="font-sans text-sm text-danger-foreground">
        {query.error}
      </Text>
    );
  }
  if (children === undefined) {
    return (
      <Text className="font-sans text-sm text-foreground-secondary">
        <T>Loading…</T>
      </Text>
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

function CollapsibleThinking(props: { readonly text: string }) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  return (
    <View className="rounded-lg border border-border-subtle bg-subtle px-2.5 py-2">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={gt("Thinking")}
        onPress={() => setExpanded((current) => !current)}
        className="flex-row items-center gap-1.5"
      >
        <SymbolView
          name={expanded ? "chevron.down" : "chevron.right"}
          size={10}
          tintColorClassName="accent-icon-subtle"
          type="monochrome"
        />
        <Text className="font-zerocode-medium text-xs text-foreground-secondary">
          <T>Thinking</T>
        </Text>
      </Pressable>
      {expanded ? (
        <Text
          selectable
          className="mt-1.5 font-sans text-xs leading-relaxed text-foreground-secondary"
        >
          {props.text}
        </Text>
      ) : null}
    </View>
  );
}

function NativeChild(props: { readonly child: OrchestrationV2NativeChildWork }) {
  const gt = useGT();
  const { child } = props;
  const rawModel = typeof child.model === "string" ? child.model.trim() : "";
  const formattedModel = rawModel.length > 0 ? formatModelSlugName(rawModel) : null;
  return (
    <View className="gap-2">
      <View className="flex-row flex-wrap items-baseline gap-2">
        <Text className="font-zerocode-bold text-sm text-foreground">
          {child.role || gt("Subagent")}
        </Text>
        {formattedModel !== null ? (
          <Text className="font-sans text-xs text-foreground-muted">{formattedModel}</Text>
        ) : null}
      </View>
      <Text selectable className="font-sans text-sm text-foreground-secondary">
        {child.prompt}
      </Text>
      {child.truncated ? (
        <Text className="font-sans text-xs text-foreground-secondary">
          <T>Earlier steps are not shown.</T>
        </Text>
      ) : null}
      {child.steps === null ? (
        <Text className="font-sans text-xs text-foreground-secondary">
          <T>No transcript yet.</T>
        </Text>
      ) : (
        <View className="gap-3 border-l border-border ps-3">
          {child.steps.map((step) => (
            <NativeChildStep key={step.index} step={step} />
          ))}
        </View>
      )}
    </View>
  );
}

function NativeChildStep(props: { readonly step: OrchestrationV2NativeChildStep }) {
  const messages = useMessages();
  const { step } = props;
  const label = formatNativeChildStepLabel(step, messages);
  const statusLabel = formatNativeChildStepStatus(step.status, messages);
  const thinking = typeof step.thinking === "string" ? step.thinking.trim() : "";
  const isToolResult = normalizeStepType(step.type) === "GENERIC";
  return (
    <View className="gap-1.5">
      <Text className="font-zerocode-medium text-xs text-foreground-muted">
        {statusLabel !== null ? `${label} · ${statusLabel}` : label}
      </Text>
      {thinking.length > 0 ? <CollapsibleThinking text={thinking} /> : null}
      {step.toolCalls.length === 0 ? null : (
        <View className="gap-1">
          {step.toolCalls.map((call, index) => {
            const formatted = formatNativeChildToolCall(call, messages);
            return (
              /* oxlint-disable react/no-array-index-key -- Tool calls in a historical step are immutable ordered entries. */
              <View
                key={`${index}:${call.name}`}
                className="gap-0.5 rounded-lg bg-subtle px-2.5 py-1.5"
              >
                <Text selectable className="font-zerocode-medium text-xs text-foreground">
                  {formatted.title}
                </Text>
                {formatted.detail !== null ? (
                  <Text
                    selectable
                    className="font-mono text-2xs leading-normal text-foreground-muted"
                  >
                    {formatted.detail}
                  </Text>
                ) : null}
              </View>
              /* oxlint-enable react/no-array-index-key */
            );
          })}
        </View>
      )}
      {step.text === null || step.text.trim().length === 0 ? null : isToolResult ? (
        <View className="rounded-lg bg-subtle px-2.5 py-2">
          <Text selectable className="font-mono text-2xs leading-relaxed text-foreground-secondary">
            {step.text}
          </Text>
        </View>
      ) : (
        <Text selectable className="font-sans text-sm leading-relaxed text-foreground">
          {step.text}
        </Text>
      )}
    </View>
  );
}
