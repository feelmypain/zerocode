import type { OrchestrationV2Run, OrchestrationV2ThreadProjection } from "@zerocode/contracts";
import * as DateTime from "effect/DateTime";

export function queuedRunsByPosition(runs: ReadonlyArray<OrchestrationV2Run>) {
  return runs
    .filter((run) => run.status === "queued")
    .sort(
      (left, right) =>
        (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal) ||
        left.ordinal - right.ordinal,
    );
}

export function queuedRunGroups(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
) {
  const completions: OrchestrationV2Run[] = [];
  const messages: OrchestrationV2Run[] = [];
  const queued = queuedRunsByPosition(projection.runs);
  if (!queued.length) return { completions, messages };
  const automaticCompletionMessageIds = new Set(
    projection.messages
      .filter((message) => message.delegatedCompletion !== undefined)
      .map((message) => message.id),
  );
  for (const run of queued) {
    if (automaticCompletionMessageIds.has(run.userMessageId)) completions.push(run);
    else messages.push(run);
  }
  return { completions, messages };
}

export function queuedRunsInDeliveryOrder(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
): ReadonlyArray<OrchestrationV2Run> {
  const { completions, messages } = queuedRunGroups(projection);
  if (completions.length === 0) return messages;
  if (messages.length === 0) return completions;
  // Completions and messages each keep their queue order and interleave by request time,
  // so neither kind can hold the other back while more of it keeps arriving.
  const ordered: Array<OrchestrationV2Run> = [];
  let completionIndex = 0;
  let messageIndex = 0;
  for (;;) {
    const completion = completions[completionIndex];
    const message = messages[messageIndex];
    if (completion === undefined || message === undefined) {
      return [...ordered, ...completions.slice(completionIndex), ...messages.slice(messageIndex)];
    }
    if (
      DateTime.toEpochMillis(completion.requestedAt) <= DateTime.toEpochMillis(message.requestedAt)
    ) {
      ordered.push(completion);
      completionIndex += 1;
    } else {
      ordered.push(message);
      messageIndex += 1;
    }
  }
}
