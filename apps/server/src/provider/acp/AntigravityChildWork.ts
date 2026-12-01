// @effect-diagnostics nodeBuiltinImport:off -- node:sqlite reads the native session database read-only.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import type {
  OrchestrationV2NativeChildStep,
  OrchestrationV2NativeChildWork,
} from "@zerocode/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import {
  type NativeAntigravityFileRequest,
  type NativeAntigravityScanResult,
  nativeScanAntigravityBatch,
  resolveTranscriptScannerBinaryPath,
} from "../../usage/nativeTranscriptScanner.ts";
import {
  ANTIGRAVITY_NATIVE_ID,
  antigravityManagedPath,
  antigravityProfileRoot,
  sameAntigravityPath,
} from "./AntigravityProfilePaths.ts";
import { boundAntigravityToolText, isCutAntigravityToolText } from "./AntigravityProtocol.ts";

// Field numbers from the runtime's trajectory protos (exa.cortex_pb).
const STEP_METADATA = 5;
const METADATA_TOOL_CALL = 4;
const STEP_PLANNER_RESPONSE = 20;
const PLANNER_TOOL_CALLS = 7;
const STEP_INVOKE_SUBAGENT = 143;
const INVOKE_SPECS = 9;
const INVOKE_RESULTS = 10;
const INVOKE_SUBAGENT_STEP_TYPE = 127;

// One open reads at most this much; past any bound the batch view stays as it was.
const MAX_STEP_BYTES = 1024 * 1024;
const MAX_INVOKE_ROWS = 200;
const MAX_SCAN_BYTES = 8 * 1024 * 1024;
const MAX_CHILDREN = 16;
const TRANSCRIPT_BYTE_CAP = 256 * 1024;
const BATCH_TRANSCRIPT_BYTES = 512 * 1024;
const TRANSCRIPT_READ_CHUNK_BYTES = 64 * 1024;
const MAX_TRANSCRIPT_LINE_BYTES = 2 * 1024 * 1024;
const STEP_TEXT_CAP = 4_000;
const TOOL_INPUT_CAP = 1_000;
const RUN_COMMAND_TITLE_CAP = 80;
const MAX_MESSAGE_FILES = 1024;
const MAX_DETACHED_CHILDREN = 512;

/** ZeroCode's title for a batch whose launch text it never saw. */
export const ANTIGRAVITY_SUBAGENT_BATCH_TITLE = "Antigravity subagent batch";

interface AntigravityChildLaunch {
  readonly role: string;
  readonly prompt: string;
}

const LaunchInput = Schema.Struct({
  Role: Schema.optional(Schema.NullOr(Schema.String)),
  Prompt: Schema.String,
});
const SwarmAddInput = Schema.Struct({
  action: Schema.String,
  name: Schema.optional(Schema.NullOr(Schema.String)),
  role: Schema.optional(Schema.NullOr(Schema.String)),
  brief: Schema.optional(Schema.NullOr(Schema.String)),
  n: Schema.optional(Schema.NullOr(Schema.Number)),
  tasks: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
});
// agy 1.5 launches one child per call with a flat input; earlier releases send a batch.
const decodeLaunchInput = Schema.decodeUnknownOption(
  Schema.Union([Schema.Struct({ Subagents: Schema.NonEmptyArray(LaunchInput) }), LaunchInput]),
);
const decodeSwarmAddInput = Schema.decodeUnknownOption(SwarmAddInput);

// The tool input is untrusted; a huge `n` must not allocate a launch per requested worker.
const MAX_SWARM_ADD_LAUNCHES = 64;

function swarmAddLaunches(input: unknown): ReadonlyArray<AntigravityChildLaunch> | undefined {
  const decoded = Option.getOrUndefined(decodeSwarmAddInput(input));
  if (decoded === undefined || decoded.action.trim().toLowerCase() !== "add") return undefined;
  const baseName = decoded.name?.trim().replace(/^@/, "") ?? "";
  const brief = decoded.brief?.trim() ?? "";
  const tasks = decoded.tasks ?? [];
  const requestedCount =
    typeof decoded.n === "number" && Number.isFinite(decoded.n) ? Math.trunc(decoded.n) : 0;
  const count = Math.min(Math.max(tasks.length, requestedCount, 1), MAX_SWARM_ADD_LAUNCHES);
  const trimmedRole = decoded.role?.trim() ?? "";
  const roleSuffix = trimmedRole.length > 0 && trimmedRole !== "worker" ? ` (${trimmedRole})` : "";

  if (count === 1) {
    const task = tasks[0]?.trim() ?? "";
    const prompt = brief.length > 0 && task.length > 0 ? `${brief}\n\n${task}` : brief || task;
    return [
      {
        role: baseName.length > 0 ? `@${baseName}${roleSuffix}` : `Swarm worker${roleSuffix}`,
        prompt,
      },
    ];
  }

  return Array.from({ length: count }, (_, index) => {
    const task = tasks[index]?.trim() ?? "";
    const prompt = brief.length > 0 && task.length > 0 ? `${brief}\n\n${task}` : task || brief;
    const role =
      baseName.length > 0
        ? `@${baseName}-${index + 1}${roleSuffix}`
        : `Swarm worker ${index + 1}${roleSuffix}`;
    return { role, prompt };
  });
}

/** `invoke_subagent` or native `swarm` (`action: "add"`) arguments. */
export function antigravitySubagentLaunches(
  input: unknown,
): ReadonlyArray<AntigravityChildLaunch> | undefined {
  const classic = Option.getOrUndefined(
    Option.map(decodeLaunchInput(input), (decoded) =>
      ("Subagents" in decoded ? decoded.Subagents : [decoded]).map((entry) => ({
        role: entry.Role ?? "",
        prompt: entry.Prompt,
      })),
    ),
  );
  return classic ?? swarmAddLaunches(input);
}

/** Batch title and prompt; reads match permission-prompt tool call ids against this exact text. */
export function describeAntigravitySubagentLaunches(
  launches: ReadonlyArray<AntigravityChildLaunch>,
) {
  const [only] = launches;
  return launches.length === 1 && only !== undefined
    ? { title: only.role, prompt: only.prompt }
    : {
        title: launches.map((launch) => launch.role).join(", "),
        prompt: launches.map((launch) => `${launch.role}\n${launch.prompt}`).join("\n\n"),
      };
}

/** Length-delimited fields only; varints and fixed values are skipped. */
export function protoFields(bytes: Uint8Array): ReadonlyArray<readonly [number, Uint8Array]> {
  const fields: Array<readonly [number, Uint8Array]> = [];
  let offset = 0;
  const varint = () => {
    let value = 0;
    for (let shift = 0; shift < 64; shift += 7) {
      const byte = bytes[offset++];
      if (byte === undefined) throw new Error("Truncated varint");
      value += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) return value;
    }
    throw new Error("Overlong varint");
  };
  while (offset < bytes.length) {
    const key = varint();
    const wire = key % 8;
    const field = Math.floor(key / 8);
    if (wire === 0) varint();
    else if (wire === 1) offset += 8;
    else if (wire === 5) offset += 4;
    else if (wire === 2) {
      const length = varint();
      if (offset + length > bytes.length) throw new Error("Truncated field");
      fields.push([field, bytes.subarray(offset, offset + length)]);
      offset += length;
    } else throw new Error("Unsupported wire type");
  }
  if (offset > bytes.length) throw new Error("Truncated field");
  return fields;
}

// Keep a leading byte order mark: ZeroCode stores launch text with it.
const textDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const messages = (bytes: Uint8Array, field: number) =>
  protoFields(bytes).flatMap(([number, value]) => (number === field ? [value] : []));
const message = (bytes: Uint8Array | undefined, field: number) =>
  bytes === undefined ? undefined : messages(bytes, field)[0];
const text = (bytes: Uint8Array | undefined, field: number) => {
  const value = message(bytes, field);
  return value === undefined ? undefined : textDecoder.decode(value);
};

interface InvokeRecord {
  readonly toolCallId: string | undefined;
  readonly launches: ReadonlyArray<AntigravityChildLaunch>;
  readonly children: ReadonlyArray<{
    readonly conversationId: string;
    readonly logUri?: string | undefined;
  }>;
}

/** Undefined for steps this reader cannot decode, so they never count as proof. */
const safely =
  <A>(decode: (payload: Uint8Array) => A) =>
  (payload: Uint8Array): A | undefined => {
    try {
      return decode(payload);
    } catch {
      return undefined;
    }
  };

const decodeInvokeRecord = safely((payload): InvokeRecord | undefined => {
  const invoke = message(payload, STEP_INVOKE_SUBAGENT);
  if (invoke === undefined) return undefined;
  const children = messages(invoke, INVOKE_RESULTS).map((result) => {
    const rawLogUri = text(result, 2)?.trim();
    return {
      conversationId: text(result, 1) ?? "",
      ...(rawLogUri !== undefined && rawLogUri.length > 0 ? { logUri: rawLogUri } : {}),
    };
  });
  return {
    toolCallId: text(message(message(payload, STEP_METADATA), METADATA_TOOL_CALL), 1),
    launches: messages(invoke, INVOKE_SPECS).map((spec) => ({
      role: text(spec, 2) ?? "",
      prompt: text(spec, 3) ?? "",
    })),
    children,
  };
});

const plannerInvokeCallIds = safely((payload): ReadonlyArray<string> => {
  const planner = message(payload, STEP_PLANNER_RESPONSE);
  if (planner === undefined) return [];
  return messages(planner, PLANNER_TOOL_CALLS).flatMap((call) => {
    const id = text(call, 1);
    return text(call, 2) === "invoke_subagent" && id !== undefined ? [id] : [];
  });
});

const payloadOf = (row: unknown) =>
  row !== null &&
  typeof row === "object" &&
  "step_payload" in row &&
  row.step_payload instanceof Uint8Array
    ? row.step_payload
    : undefined;

interface BatchLaunch {
  readonly title: string | null;
  readonly prompt: string;
}

const plannerCallIdsAt = (database: NodeSqlite.DatabaseSync, plannerIdx: number) => {
  const planner = payloadOf(
    database
      .prepare(
        "SELECT step_payload FROM steps WHERE idx = ? AND step_format = 0 AND length(step_payload) <= ?",
      )
      .get(plannerIdx, MAX_STEP_BYTES),
  );
  return planner === undefined ? undefined : plannerInvokeCallIds(planner);
};

/**
 * Auto-approved calls carry `<sessionId>:<plannerStep>`; the record with that planner call's id
 * is the proof. Permission prompts carry a random id, so the launch text must match one record
 * no auto-approved sibling claims, and no sibling may share the text.
 */
function findInvokeRecord(
  database: NodeSqlite.DatabaseSync,
  input: {
    readonly rootSessionId: string;
    readonly nativeTaskId: string;
    readonly launch: BatchLaunch;
    readonly siblings: ReadonlyArray<BatchLaunch & { readonly nativeTaskId: string }>;
  },
): InvokeRecord | undefined {
  const plannerIdxOf = (nativeTaskId: string) => {
    const stepId = /^(.+):(\d+)$/.exec(nativeTaskId);
    return stepId === null ? undefined : stepId[1] === input.rootSessionId ? Number(stepId[2]) : -1;
  };
  const plannerIdx = plannerIdxOf(input.nativeTaskId);
  if (plannerIdx !== undefined) {
    if (plannerIdx < 0) return undefined;
    const callIds = plannerCallIdsAt(database, plannerIdx) ?? [];
    const [callId] = callIds;
    if (callIds.length !== 1) return undefined;
    // The record follows the planner step that issued the call.
    let rows = 0;
    let bytes = 0;
    for (const row of database
      .prepare(
        // SQLite returns only in-bound payloads, so an oversized row never reaches this process.
        "SELECT length(step_payload) AS size, CASE WHEN length(step_payload) <= ? THEN step_payload END AS step_payload FROM steps WHERE step_type = ? AND step_format = 0 AND idx > ? ORDER BY idx",
      )
      .iterate(MAX_STEP_BYTES, INVOKE_SUBAGENT_STEP_TYPE, plannerIdx)) {
      const size = row !== null && typeof row === "object" && "size" in row ? Number(row.size) : 0;
      rows += 1;
      bytes += size;
      if (rows > MAX_INVOKE_ROWS || size > MAX_STEP_BYTES || bytes > MAX_SCAN_BYTES)
        return undefined;
      const payload = payloadOf(row);
      const record = payload === undefined ? undefined : decodeInvokeRecord(payload);
      if (record !== undefined && record.toolCallId === callId) return complete(record);
    }
    return undefined;
  }
  database.exec("BEGIN");
  try {
    const totals = database
      .prepare(
        "SELECT count(*) AS rows, coalesce(sum(length(step_payload)), 0) AS bytes, coalesce(max(length(step_payload)), 0) AS largest, sum(step_format != 0) AS other FROM steps WHERE step_type = ?",
      )
      .get(INVOKE_SUBAGENT_STEP_TYPE);
    const total = (key: string) =>
      totals !== undefined && key in totals ? Number(totals[key as keyof typeof totals] ?? 0) : 0;
    const normalizeLaunchText = (value: string | null): string | null =>
      value?.startsWith("[Earlier output truncated]\n\n")
        ? `[Earlier output truncated]\n\n${value
            .slice("[Earlier output truncated]\n\n".length)
            .replace(/^[\uDC00-\uDFFF]/u, "")}`
        : value;
    const targetTitle = normalizeLaunchText(input.launch.title);
    const targetPrompt = normalizeLaunchText(input.launch.prompt);
    const sameText = (launch: BatchLaunch) =>
      normalizeLaunchText(launch.title) === targetTitle &&
      normalizeLaunchText(launch.prompt) === targetPrompt;
    if (
      input.siblings.some(sameText) ||
      total("rows") > MAX_INVOKE_ROWS ||
      total("bytes") > MAX_SCAN_BYTES ||
      total("largest") > MAX_STEP_BYTES ||
      total("other") > 0
    ) {
      return undefined;
    }
    const claimed = new Set<string>();
    for (const sibling of input.siblings) {
      const idx = plannerIdxOf(sibling.nativeTaskId);
      // A sibling whose launch text is missing, or cut under the same roles, or whose planner step
      // is unreadable, cannot be ruled out.
      if (idx === undefined) {
        if (
          sibling.title === ANTIGRAVITY_SUBAGENT_BATCH_TITLE ||
          (sibling.title !== null && isCutAntigravityToolText(sibling.title)) ||
          (isCutAntigravityToolText(sibling.prompt) &&
            (sibling.title === null || sibling.title === input.launch.title))
        )
          return undefined;
        continue;
      }
      if (idx < 0) continue;
      const callIds = plannerCallIdsAt(database, idx);
      if (callIds === undefined || callIds.length === 0) return undefined;
      for (const callId of callIds) claimed.add(callId);
    }
    const matches: Array<InvokeRecord> = [];
    for (const row of database
      .prepare(
        "SELECT step_payload FROM steps WHERE step_type = ? AND step_format = 0 ORDER BY idx",
      )
      .iterate(INVOKE_SUBAGENT_STEP_TYPE)) {
      const payload = payloadOf(row);
      const record = payload === undefined ? undefined : decodeInvokeRecord(payload);
      // An unreadable record could be an identical launch, so uniqueness is unproven.
      if (record === undefined) return undefined;
      if (record.toolCallId !== undefined && claimed.has(record.toolCallId)) continue;
      // ZeroCode stored the launch from the bounded tool payload, so bound the record the same way.
      const described = describeAntigravitySubagentLaunches(
        record.launches.map((launch) => ({
          role: boundAntigravityToolText(launch.role),
          prompt: boundAntigravityToolText(launch.prompt),
        })),
      );
      if (sameText(described)) {
        matches.push(record);
      }
    }
    const [match] = matches;
    return matches.length === 1 && match !== undefined ? complete(match) : undefined;
  } finally {
    try {
      database.exec("ROLLBACK");
    } catch {
      // Ignore if SQLite already closed or rolled back the read transaction.
    }
  }
}

const complete = (record: InvokeRecord) =>
  record.launches.length === record.children.length &&
  record.children.length <= MAX_CHILDREN &&
  record.children.every((child) => ANTIGRAVITY_NATIVE_ID.test(child.conversationId))
    ? record
    : undefined;

const TranscriptLine = Schema.Struct({
  step_index: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  type: Schema.String,
  status: Schema.optional(Schema.String),
  content: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
  thinking: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
  created_at: Schema.optional(Schema.String),
  tool_calls: Schema.optional(
    Schema.Array(Schema.Struct({ name: Schema.String, args: Schema.optional(Schema.Unknown) })),
  ),
});
type ParsedTranscriptLine = Schema.Schema.Type<typeof TranscriptLine>;
const decodeTranscriptLine = Schema.decodeUnknownOption(Schema.fromJsonString(TranscriptLine));

// The runtime records each tool argument value as JSON text.
const decodeArgument = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const toolArguments = (args: unknown) =>
  Predicate.isObject(args) && !Array.isArray(args)
    ? Object.fromEntries(
        Object.entries(args).map(([key, value]) => [
          key,
          typeof value === "string" ? Option.getOrElse(decodeArgument(value), () => value) : value,
        ]),
      )
    : (args ?? {});

// Copy truncated text so V8 releases the original large line string.
function copyDetachedText(text: string): string {
  return Buffer.from(text, "utf16le").toString("utf16le");
}

function capText(value: string, limit: number): string {
  if (value.length <= limit) return value;
  let end = limit;
  if (end > 0) {
    const prev = value.charCodeAt(end - 1);
    const next = value.charCodeAt(end);
    if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      end -= 1;
    }
  }
  return copyDetachedText(`${value.slice(0, end)}…`);
}

const nonEmptyTrimmed = (value: string | undefined): string | undefined =>
  value !== undefined && value.trim().length > 0 ? value : undefined;

const ANTIGRAVITY_TOOL_TIMESTAMP_PREFIX =
  /^(?:Created At: [^\r\n]*\r?\nCompleted At: [^\r\n]*(?:\r?\n|$))+/u;

function stripAntigravityToolOutputTimestamps(text: string): string {
  return text.replace(ANTIGRAVITY_TOOL_TIMESTAMP_PREFIX, "");
}

const HIGH_PRIORITY_MESSAGE = "MESSAGE_PRIORITY_HIGH";
const LOW_PRIORITY_MESSAGE = "MESSAGE_PRIORITY_LOW";
const HIGH_PRIORITY_MARKER = `priority=${HIGH_PRIORITY_MESSAGE}`;
const LOW_PRIORITY_MARKER = `priority=${LOW_PRIORITY_MESSAGE}`;

function compactSystemMessageContent(content: string, limit: number): string {
  let capped = capText(content, limit);
  if (capped.length !== content.length) {
    if (content.includes(HIGH_PRIORITY_MARKER) && !capped.includes(HIGH_PRIORITY_MARKER)) {
      capped = `${capped} ${HIGH_PRIORITY_MARKER}`;
    } else if (content.includes(LOW_PRIORITY_MARKER) && !capped.includes(LOW_PRIORITY_MARKER)) {
      capped = `${capped} ${LOW_PRIORITY_MARKER}`;
    }
  }
  return capped;
}

function compactDetachedTranscriptLine(parsed: ParsedTranscriptLine): ParsedTranscriptLine {
  if (parsed.type === "SYSTEM_MESSAGE") {
    const content =
      parsed.content !== undefined
        ? compactSystemMessageContent(parsed.content, STEP_TEXT_CAP)
        : undefined;
    return {
      step_index: parsed.step_index,
      type: parsed.type,
      ...(parsed.status !== undefined ? { status: parsed.status } : {}),
      ...(content !== undefined ? { content } : {}),
      ...(parsed.model !== undefined ? { model: parsed.model } : {}),
      ...(parsed.created_at !== undefined ? { created_at: parsed.created_at } : {}),
    };
  }
  const rawContent =
    parsed.type === "GENERIC" && parsed.content !== undefined
      ? stripAntigravityToolOutputTimestamps(parsed.content)
      : parsed.content;
  const content = rawContent !== undefined ? capText(rawContent, STEP_TEXT_CAP) : undefined;
  const error = parsed.error !== undefined ? capText(parsed.error, STEP_TEXT_CAP) : undefined;
  const thinking =
    parsed.type === "GENERIC" || parsed.thinking === undefined
      ? undefined
      : capText(parsed.thinking, STEP_TEXT_CAP);
  return {
    step_index: parsed.step_index,
    type: parsed.type,
    ...(parsed.status !== undefined ? { status: parsed.status } : {}),
    ...(content !== undefined ? { content } : {}),
    ...(error !== undefined ? { error } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
    ...(parsed.model !== undefined ? { model: parsed.model } : {}),
    ...(parsed.created_at !== undefined ? { created_at: parsed.created_at } : {}),
    ...(parsed.tool_calls !== undefined ? { tool_calls: parsed.tool_calls } : {}),
  };
}

function isOpeningLaunchEnvelope(step: ParsedTranscriptLine, launchPrompt: string): boolean {
  if (step.step_index !== 0 || step.type !== "SYSTEM_MESSAGE") return false;
  const content = step.content?.trim() ?? "";
  if (content.length === 0) return true;
  if (
    content.startsWith("<SYSTEM_MESSAGE") ||
    content.startsWith("<USER_REQUEST") ||
    content.startsWith("[Message]")
  ) {
    return true;
  }
  if (launchPrompt.length === 0) return false;
  return content.replace(/\r\n/gu, "\n").includes(launchPrompt.replace(/\r\n/gu, "\n"));
}

/** Skips the runtime's opening envelope around the launch prompt the view already shows. */
function transcriptSteps(
  lines: ReadonlyArray<ParsedTranscriptLine>,
  prompt: string,
  truncated = false,
): ReadonlyArray<OrchestrationV2NativeChildStep> {
  const launchPrompt = prompt.trim();
  let seenPlanner = false;
  return lines.flatMap((step) => {
    if (step.type === "PLANNER_RESPONSE") {
      seenPlanner = true;
    } else if (truncated && !seenPlanner && step.type === "GENERIC") {
      return [];
    }
    if (isOpeningLaunchEnvelope(step, launchPrompt)) {
      return [];
    }
    const rawText =
      step.type === "GENERIC"
        ? (nonEmptyTrimmed(step.error) ?? step.content)
        : (nonEmptyTrimmed(step.content) ?? nonEmptyTrimmed(step.error) ?? step.content);
    const cleanedText =
      rawText !== undefined && step.type !== "PLANNER_RESPONSE" && step.type !== "SYSTEM_MESSAGE"
        ? stripAntigravityToolOutputTimestamps(rawText)
        : rawText;
    return [
      {
        index: step.step_index,
        type: step.type,
        status: step.status ?? null,
        text: cleanedText !== undefined ? capText(cleanedText, STEP_TEXT_CAP) : null,
        thinking:
          nonEmptyTrimmed(step.thinking) !== undefined
            ? capText(step.thinking!, STEP_TEXT_CAP)
            : null,
        createdAt: step.created_at ?? null,
        toolCalls: (step.tool_calls ?? []).map((call) => ({
          name: call.name,
          input: capText(JSON.stringify(toolArguments(call.args)), TOOL_INPUT_CAP),
        })),
      },
    ];
  });
}

async function openManagedTranscript(profileRoot: string, conversationId: string, logUri?: string) {
  const expected = (
    await antigravityManagedPath(
      profileRoot,
      ["antigravity-acp", "brain", conversationId, ".system_generated", "logs", "transcript.jsonl"],
      "file",
    )
  )?.path;
  if (expected === undefined) return undefined;
  if (logUri !== undefined) {
    let named: string;
    try {
      named = NodeURL.fileURLToPath(logUri);
    } catch {
      return undefined;
    }
    const resolved = await NodeFSP.realpath(named).catch(() => undefined);
    if (resolved === undefined || !sameAntigravityPath(resolved, expected)) return undefined;
  }
  try {
    const handle = await NodeFSP.open(
      expected,
      NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0),
    );
    const stat = await handle.stat();
    if (!stat.isFile()) {
      await handle.close();
      return undefined;
    }
    return { handle, size: stat.size };
  } catch {
    return undefined;
  }
}

interface ChildTranscriptTail {
  readonly lines: ReadonlyArray<ParsedTranscriptLine | null>;
  readonly lastStep: ParsedTranscriptLine | undefined;
  readonly truncated: boolean;
  readonly model: string | null;
}

/** Reads and decodes the bounded tail of a child's unlinked transcript file, line by line. */
async function readChildTranscriptTail(
  profileRoot: string,
  conversationId: string,
  byteCap: number,
  logUri?: string,
  options?: { readonly compact?: boolean },
): Promise<ChildTranscriptTail | undefined> {
  const opened = await openManagedTranscript(profileRoot, conversationId, logUri);
  if (opened === undefined) return undefined;
  const compact = options?.compact === true;
  try {
    const tailStart = Math.max(0, opened.size - byteCap);
    // One extra byte tells whether the retained tail starts on a line boundary.
    const readStart = Math.max(0, tailStart - 1);
    const totalToRead = opened.size - readStart;
    if (totalToRead === 0) {
      return { lines: [], lastStep: undefined, truncated: tailStart > 0, model: null };
    }

    const lines: Array<ParsedTranscriptLine | null> = [];
    let model: string | null = null;
    let lastStep: ParsedTranscriptLine | undefined;

    const onInvalidOrOversizedLine = () => {
      lastStep = undefined;
      if (compact) lines.push(null);
    };

    const processLine = (rawLine: string) => {
      if (rawLine.length === 0) return;
      const decoded = Option.getOrUndefined(decodeTranscriptLine(rawLine));
      if (decoded === undefined) {
        onInvalidOrOversizedLine();
        return;
      }
      const trimmedModel = decoded.model?.trim();
      if (trimmedModel !== undefined && trimmedModel.length > 0) {
        model = trimmedModel;
      }
      const stored = compact ? compactDetachedTranscriptLine(decoded) : decoded;
      lastStep = stored;
      lines.push(stored);
    };

    const chunkBuffer = Buffer.allocUnsafe(Math.min(TRANSCRIPT_READ_CHUNK_BYTES, totalToRead));
    let position = readStart;
    let remaining = totalToRead;
    let skippingPartialFirstLine = tailStart > 0;
    let pendingChunks: Array<Buffer> = [];
    let pendingBytes = 0;
    let pendingOversized = false;

    const flushLineBytes = (segment: Buffer) => {
      if (pendingOversized) {
        onInvalidOrOversizedLine();
        pendingChunks = [];
        pendingBytes = 0;
        pendingOversized = false;
        return;
      }
      let lineBytes: Buffer;
      if (pendingChunks.length === 0) {
        lineBytes = segment;
      } else {
        if (pendingBytes + segment.length > MAX_TRANSCRIPT_LINE_BYTES) {
          onInvalidOrOversizedLine();
          pendingChunks = [];
          pendingBytes = 0;
          return;
        }
        pendingChunks.push(segment);
        lineBytes = Buffer.concat(pendingChunks, pendingBytes + segment.length);
        pendingChunks = [];
        pendingBytes = 0;
      }
      const trimmed =
        lineBytes.length > 0 && lineBytes[lineBytes.length - 1] === 0x0d
          ? lineBytes.subarray(0, lineBytes.length - 1)
          : lineBytes;
      if (trimmed.length === 0) return;
      processLine(trimmed.toString("utf8"));
    };

    while (remaining > 0) {
      const toRead = Math.min(chunkBuffer.length, remaining);
      const { bytesRead } = await opened.handle.read(chunkBuffer, 0, toRead, position);
      if (bytesRead === 0) break;
      position += bytesRead;
      remaining -= bytesRead;
      const chunk = chunkBuffer.subarray(0, bytesRead);
      let offset = 0;

      while (offset < chunk.length) {
        const newline = chunk.indexOf(0x0a, offset);
        if (skippingPartialFirstLine) {
          if (newline === -1) {
            offset = chunk.length;
            break;
          }
          skippingPartialFirstLine = false;
          offset = newline + 1;
          continue;
        }
        if (newline !== -1) {
          flushLineBytes(chunk.subarray(offset, newline));
          offset = newline + 1;
        } else {
          const tail = chunk.subarray(offset);
          if (!pendingOversized) {
            if (pendingBytes + tail.length > MAX_TRANSCRIPT_LINE_BYTES) {
              pendingChunks = [];
              pendingBytes = 0;
              pendingOversized = true;
            } else {
              pendingChunks.push(Buffer.from(tail));
              pendingBytes += tail.length;
            }
          }
          offset = chunk.length;
        }
      }
    }

    if (!skippingPartialFirstLine && (pendingOversized || pendingBytes > 0)) {
      flushLineBytes(Buffer.alloc(0));
    }

    return { lines, lastStep, truncated: tailStart > 0, model };
  } finally {
    await opened.handle.close();
  }
}

/** Reads the tail of the transcript at the named child's own unlinked profile path. */
async function readChildTranscript(
  profileRoot: string,
  child: InvokeRecord["children"][number],
  prompt: string,
  byteCap: number,
) {
  const tail = await readChildTranscriptTail(
    profileRoot,
    child.conversationId,
    byteCap,
    child.logUri,
  );
  if (tail === undefined) return undefined;
  const parsedLines = tail.lines.filter((line): line is ParsedTranscriptLine => line !== null);
  return {
    steps: transcriptSteps(parsedLines, prompt, tail.truncated),
    truncated: tail.truncated,
    model: tail.model,
  };
}

class AntigravityChildWorkReadError extends Schema.TaggedError<AntigravityChildWorkReadError>()(
  "AntigravityChildWorkReadError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not read Antigravity subagent records.";
  }
}

/** Children a subagent tool call launched, proven by the parent's own session record. */
export const readAntigravityChildWork = Effect.fn("readAntigravityChildWork")(function* (input: {
  readonly profileDirectory: string;
  readonly rootSessionId: string;
  readonly nativeTaskId: string;
  readonly launch: BatchLaunch;
  /** The thread's other Antigravity batches from this instance. */
  readonly siblings: ReadonlyArray<BatchLaunch & { readonly nativeTaskId: string }>;
}) {
  if (!ANTIGRAVITY_NATIVE_ID.test(input.rootSessionId)) return [];
  return yield* Effect.tryPromise({
    try: async (): Promise<ReadonlyArray<OrchestrationV2NativeChildWork>> => {
      const profileRoot = await antigravityProfileRoot(input.profileDirectory);
      if (profileRoot === undefined) return [];
      let record = await findDetachedInvokeRecord(
        profileRoot,
        input.rootSessionId,
        input.nativeTaskId,
      );
      if (record === undefined) {
        const databasePath = (
          await antigravityManagedPath(
            profileRoot,
            ["antigravity-acp", "conversations", `${input.rootSessionId}.db`],
            "file",
          )
        )?.path;
        if (databasePath === undefined) return [];
        const database = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
        try {
          database.exec("PRAGMA busy_timeout = 500");
          const hasSteps =
            database
              .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'")
              .get() !== undefined;
          if (hasSteps) {
            record = findInvokeRecord(database, input);
          }
        } finally {
          database.close();
        }
      }
      if (record === undefined) return [];
      const { launches, children } = record;
      // One budget for the whole batch, so the response stays small however many children ran.
      const byteCap = Math.min(
        TRANSCRIPT_BYTE_CAP,
        Math.floor(BATCH_TRANSCRIPT_BYTES / Math.max(1, children.length)),
      );
      return Promise.all(
        children.map(async (child, index) => {
          const transcript = await readChildTranscript(
            profileRoot,
            child,
            launches[index]?.prompt ?? "",
            byteCap,
          ).catch(() => undefined);
          return {
            conversationId: child.conversationId,
            role: launches[index]?.role ?? "",
            prompt: launches[index]?.prompt ?? "",
            model: transcript?.model ?? null,
            steps: transcript?.steps ?? null,
            truncated: transcript?.truncated ?? false,
          };
        }),
      );
    },
    catch: (cause) => new AntigravityChildWorkReadError({ cause }),
  });
});

const decodeChildMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      sender: Schema.String,
      content: Schema.optional(Schema.NullOr(Schema.String)),
      timestamp: Schema.optional(Schema.NullOr(Schema.Union([Schema.String, Schema.Number]))),
      createdAt: Schema.optional(Schema.NullOr(Schema.String)),
      created_at: Schema.optional(Schema.NullOr(Schema.String)),
      sourceMetadata: Schema.optional(
        Schema.NullOr(
          Schema.Struct({
            tool: Schema.optional(
              Schema.NullOr(
                Schema.Struct({
                  conversationId: Schema.optional(Schema.NullOr(Schema.String)),
                  toolCall: Schema.optional(
                    Schema.NullOr(
                      Schema.Struct({
                        id: Schema.String,
                        name: Schema.String,
                        argumentsJson: Schema.optional(Schema.NullOr(Schema.String)),
                      }),
                    ),
                  ),
                }),
              ),
            ),
          }),
        ),
      ),
    }),
  ),
);

const decodeDetachedSubagent = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      conversationId: Schema.optional(Schema.NullOr(Schema.String)),
      state: Schema.optional(Schema.NullOr(Schema.String)),
      subagentDescriptor: Schema.optional(
        Schema.NullOr(
          Schema.Struct({
            role: Schema.optional(Schema.NullOr(Schema.String)),
          }),
        ),
      ),
    }),
  ),
);

interface ChildMessage {
  readonly sender: string;
  readonly content: string | undefined;
  readonly timestampMs: number;
  readonly fileName: string;
  readonly sourceMetadata:
    | {
        readonly tool?:
          | {
              readonly conversationId?: string | null | undefined;
              readonly toolCall?:
                | {
                    readonly id: string;
                    readonly name: string;
                    readonly argumentsJson?: string | null | undefined;
                  }
                | null
                | undefined;
            }
          | null
          | undefined;
      }
    | undefined;
}

function parseMessageTimestampMs(
  decoded: {
    readonly timestamp?: string | number | null | undefined;
    readonly createdAt?: string | null | undefined;
    readonly created_at?: string | null | undefined;
  },
  mtimeMs: number,
): number {
  if (typeof decoded.timestamp === "number" && Number.isFinite(decoded.timestamp)) {
    return decoded.timestamp;
  }
  for (const candidate of [decoded.timestamp, decoded.createdAt, decoded.created_at]) {
    if (typeof candidate === "string") {
      const parsed = Date.parse(candidate);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return mtimeMs;
}

/** Reads valid bounded messages from a conversation's inbox, skipping corrupt or oversized files. */
async function readInbox(
  profileRoot: string,
  conversationId: string,
): Promise<ReadonlyArray<ChildMessage>> {
  const directory = ["antigravity-acp", "brain", conversationId, ".system_generated", "messages"];
  const inbox = await antigravityManagedPath(profileRoot, directory, "directory");
  if (inbox === undefined) return [];
  const entries = await NodeFSP.readdir(inbox.path).catch(() => undefined);
  if (entries === undefined) return [];
  // `read.json` is the runtime's read receipts, not a message.
  const names = entries.filter((name) => name.endsWith(".json") && name !== "read.json");
  if (names.length > MAX_MESSAGE_FILES) return [];
  const decodedMessages = await mapBounded(names, DETACHED_CHILD_IO_CONCURRENCY, async (name) => {
    try {
      const file = await antigravityManagedPath(profileRoot, [...directory, name], "file");
      if (file === undefined || file.info.size > MAX_STEP_BYTES) return undefined;
      const raw = await NodeFSP.readFile(file.path, "utf8");
      const decoded = Option.getOrUndefined(decodeChildMessage(raw));
      if (decoded === undefined) return undefined;
      return {
        sender: decoded.sender,
        content: decoded.content ?? undefined,
        timestampMs: parseMessageTimestampMs(decoded, file.info.mtimeMs),
        fileName: name,
        sourceMetadata: decoded.sourceMetadata ?? undefined,
      } satisfies ChildMessage;
    } catch {
      return undefined;
    }
  });
  return decodedMessages.filter((entry): entry is ChildMessage => entry !== undefined);
}

async function listDetachedChildIds(
  profileRoot: string,
  rootSessionId: string,
): Promise<ReadonlyArray<string> | undefined> {
  const children = await antigravityManagedPath(
    profileRoot,
    ["antigravity-acp", "brain", rootSessionId, ".system_generated", "subagents"],
    "directory",
  );
  if (children === undefined) return undefined;
  const entries = await NodeFSP.readdir(children.path).catch(() => undefined);
  if (entries === undefined) return undefined;
  const childIds = entries.flatMap((name) =>
    name.endsWith(".json") && ANTIGRAVITY_NATIVE_ID.test(name.slice(0, -5))
      ? [name.slice(0, -5)]
      : [],
  );
  return childIds.length > MAX_DETACHED_CHILDREN ? undefined : childIds;
}

function detachedLaunchCall(message: ChildMessage, rootSessionId: string) {
  const tool = message.sourceMetadata?.tool ?? undefined;
  const call = tool?.toolCall ?? undefined;
  const toolConvId = tool?.conversationId ?? undefined;
  return message.sender === rootSessionId &&
    (toolConvId === undefined || toolConvId === rootSessionId) &&
    (call?.name === "invoke_subagent" || call?.name === "swarm")
    ? call
    : undefined;
}

function swarmRoleLabel(descriptorRole: string | undefined): string | undefined {
  const trimmed = descriptorRole?.trim() ?? "";
  const match = /^Swarm Worker \((.+)\)$/.exec(trimmed);
  return match?.[1] !== undefined ? `@${match[1].trim()}` : undefined;
}

const decodeSwarmRoster = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      members: Schema.optional(
        Schema.NullOr(
          Schema.Record(
            Schema.String,
            Schema.Struct({
              conversation_id: Schema.optional(Schema.NullOr(Schema.String)),
              role: Schema.optional(Schema.NullOr(Schema.String)),
              desired_state: Schema.optional(Schema.NullOr(Schema.String)),
              phase: Schema.optional(Schema.NullOr(Schema.String)),
              wake_mode: Schema.optional(Schema.NullOr(Schema.String)),
            }),
          ),
        ),
      ),
    }),
  ),
);

export type AntigravityDetachedSubagentSettledStatus =
  | "idle"
  | "completed"
  | "failed"
  | "cancelled";

export type AntigravityDetachedSubagentHistoryItem =
  | {
      readonly kind: "reasoning";
      readonly key: string;
      readonly text: string;
      readonly status: "running" | "completed" | "failed";
      readonly createdAt: string | null;
    }
  | {
      readonly kind: "tool";
      readonly key: string;
      readonly toolName: string;
      readonly title: string;
      readonly input: unknown;
      readonly output: unknown;
      readonly status: "running" | "completed" | "failed";
      readonly createdAt: string | null;
    }
  | {
      readonly kind: "assistant";
      readonly key: string;
      readonly text: string;
      readonly status: "running" | "completed" | "failed";
      readonly createdAt: string | null;
    };

export interface AntigravityDetachedSubagentSnapshot {
  readonly model: string | null;
  readonly result: string | null;
  readonly items: ReadonlyArray<AntigravityDetachedSubagentHistoryItem>;
  readonly title?: string;
  readonly prompt?: string;
}

export interface AntigravityDetachedSubagentStatuses {
  readonly running: ReadonlyArray<string>;
  readonly settled: ReadonlyMap<string, AntigravityDetachedSubagentSettledStatus>;
  readonly snapshots: ReadonlyMap<string, AntigravityDetachedSubagentSnapshot>;
}

interface DiskSwarmMember {
  readonly name: string;
  readonly role: string;
  readonly settled: AntigravityDetachedSubagentSettledStatus | null;
  readonly working: boolean;
}

async function readDiskSwarmMembersByConversationId(
  profileRoot: string,
  rootSessionId: string,
): Promise<ReadonlyMap<string, DiskSwarmMember>> {
  const file = await antigravityManagedPath(
    profileRoot,
    ["antigravity-acp", "brain", rootSessionId, ".system_generated", "swarm", "members.json"],
    "file",
  );
  if (file === undefined || file.info.size > MAX_STEP_BYTES) return new Map();
  const raw = await NodeFSP.readFile(file.path, "utf8").catch(() => undefined);
  if (raw === undefined) return new Map();
  const decoded = Option.getOrUndefined(decodeSwarmRoster(raw));
  const members = decoded?.members ?? undefined;
  if (members === undefined) return new Map();
  const byConversation = new Map<string, DiskSwarmMember>();
  for (const [name, member] of Object.entries(members)) {
    const convId = member.conversation_id ?? undefined;
    if (convId === undefined || !ANTIGRAVITY_NATIVE_ID.test(convId)) continue;
    const role = member.role ?? "worker";
    if (role === "coordinator") continue;
    const phase = member.phase?.trim().toUpperCase();
    const desiredState = member.desired_state?.trim().toUpperCase();
    const wakeMode = member.wake_mode?.trim().toLowerCase();
    let settled: AntigravityDetachedSubagentSettledStatus | null = null;
    let working = false;
    if (
      desiredState === "KILLED" ||
      desiredState === "STOPPED" ||
      phase === "KILLED" ||
      phase === "CANCELLED" ||
      phase === "INTERRUPTED" ||
      phase === "STOPPED"
    ) {
      settled = "cancelled";
    } else if (phase === "FAILED" || phase === "ERROR") {
      settled = "failed";
    } else if (phase === "DONE" || phase === "COMPLETED" || phase === "FINISHED") {
      settled = "completed";
    } else if (phase === "WORKING" || phase === "RUNNING") {
      working = true;
    } else if (phase === "WAITING" || phase === "IDLE") {
      settled = "idle";
    } else if (wakeMode === "working") {
      working = true;
    } else if (wakeMode === "mentions" || wakeMode === "anything") {
      settled = "idle";
    }
    byConversation.set(convId, { name, role, settled, working });
  }
  return byConversation;
}

async function readDetachedSubagent(profileRoot: string, rootSessionId: string, childId: string) {
  const file = await antigravityManagedPath(
    profileRoot,
    [
      "antigravity-acp",
      "brain",
      rootSessionId,
      ".system_generated",
      "subagents",
      `${childId}.json`,
    ],
    "file",
  );
  if (file === undefined || file.info.size > MAX_STEP_BYTES) return undefined;
  const contents = await NodeFSP.readFile(file.path, "utf8").catch(() => undefined);
  if (contents === undefined) return undefined;
  const record = Option.getOrUndefined(decodeDetachedSubagent(contents));
  const recordConvId = record?.conversationId ?? undefined;
  return record !== undefined && (recordConvId === undefined || recordConvId === childId)
    ? record
    : undefined;
}

function resolveDetachedLaunchMetadata(input: {
  readonly toolName: string;
  readonly argumentsJson: string | undefined;
  readonly content: string | undefined;
  readonly descriptorRole: string | undefined;
  readonly swarmMember?: DiskSwarmMember | undefined;
}): {
  readonly role: string | undefined;
  readonly prompt: string | undefined;
  readonly sortName: string | undefined;
} {
  const isSwarm = input.toolName === "swarm";
  const parsedArgs =
    input.argumentsJson === undefined
      ? undefined
      : Option.getOrUndefined(decodeArgument(input.argumentsJson));
  const argLaunches = antigravitySubagentLaunches(parsedArgs);
  const descriptorLabel =
    swarmRoleLabel(input.descriptorRole) ??
    (input.swarmMember !== undefined ? `@${input.swarmMember.name}` : undefined);
  const matchedLaunch =
    isSwarm && descriptorLabel !== undefined
      ? argLaunches?.find(
          (entry) =>
            entry.role === descriptorLabel || entry.role.startsWith(`${descriptorLabel} (`),
        )
      : argLaunches?.[0];
  const swarmFallbackRole =
    descriptorLabel !== undefined &&
    input.swarmMember !== undefined &&
    input.swarmMember.role.trim().length > 0 &&
    input.swarmMember.role.trim() !== "worker"
      ? `${descriptorLabel} (${input.swarmMember.role.trim()})`
      : descriptorLabel;
  const role =
    nonEmptyTrimmed(matchedLaunch?.role) ??
    nonEmptyTrimmed(swarmFallbackRole) ??
    nonEmptyTrimmed(input.descriptorRole);
  const prompt =
    nonEmptyTrimmed(matchedLaunch?.prompt) ??
    nonEmptyTrimmed(input.content) ??
    (isSwarm ? nonEmptyTrimmed(argLaunches?.[0]?.prompt) : undefined);
  return {
    role,
    prompt,
    sortName: descriptorLabel ?? role?.trim(),
  };
}

/**
 * agy 1.5 records detached children under `subagents/` instead of a SQLite `INVOKE_SUBAGENT` step;
 * the child's own inbox carries the parent's launching `invoke_subagent` tool call id.
 */
async function findDetachedInvokeRecord(
  profileRoot: string,
  rootSessionId: string,
  nativeTaskId: string,
): Promise<InvokeRecord | undefined> {
  const childIds = await listDetachedChildIds(profileRoot, rootSessionId);
  if (childIds === undefined || childIds.length === 0) return undefined;
  const matches: Array<InvokeRecord & { readonly isSwarm: boolean }> = [];
  for (const childId of childIds) {
    const messages = await readInbox(profileRoot, childId);
    const launchMessage = messages.find(
      (message) => detachedLaunchCall(message, rootSessionId)?.id === nativeTaskId,
    );
    if (launchMessage === undefined) continue;
    const subagent = await readDetachedSubagent(profileRoot, rootSessionId, childId);
    if (subagent === undefined) return undefined;
    const call = launchMessage.sourceMetadata?.tool?.toolCall ?? undefined;
    const isSwarm = call?.name === "swarm";
    const resolved = resolveDetachedLaunchMetadata({
      toolName: call?.name ?? "",
      argumentsJson: call?.argumentsJson ?? undefined,
      content: launchMessage.content,
      descriptorRole: subagent.subagentDescriptor?.role ?? undefined,
    });
    matches.push({
      isSwarm,
      toolCallId: nativeTaskId,
      launches: [
        {
          role: resolved.role ?? "",
          prompt: resolved.prompt ?? "",
        },
      ],
      children: [{ conversationId: childId }],
    });
  }
  if (matches.length === 1) {
    return matches[0];
  }
  if (matches.length > 1 && matches.every((entry) => entry.isSwarm)) {
    const ordered = [...matches].sort((left, right) =>
      (left.launches[0]?.role ?? "").localeCompare(right.launches[0]?.role ?? "", undefined, {
        numeric: true,
      }),
    );
    return {
      toolCallId: nativeTaskId,
      launches: ordered.flatMap((entry) => entry.launches),
      children: ordered.flatMap((entry) => entry.children),
    };
  }
  return undefined;
}

const PENDING_REPLY_TAIL_BYTES = 64 * 1024;
const LAST_LINE_BYTE_CAPS = [
  PENDING_REPLY_TAIL_BYTES,
  TRANSCRIPT_BYTE_CAP,
  MAX_TRANSCRIPT_LINE_BYTES + 4,
] as const;
const WAKING_MESSAGE_PATTERN = /\[Message\][^\r\n]*\bsender=/u;
const MESSAGE_PRIORITY_PATTERN = /\bpriority=MESSAGE_PRIORITY_/u;

function isWakingSystemMessage(content: string | undefined): boolean {
  if (content === undefined) return false;
  if (content.includes(HIGH_PRIORITY_MARKER)) return true;
  if (MESSAGE_PRIORITY_PATTERN.test(content)) return false;
  return content.includes("<USER_REQUEST") || WAKING_MESSAGE_PATTERN.test(content);
}

const decodeReadReceipts = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Boolean)),
);

const decodeInboxPriorityMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.optional(Schema.String),
      priority: Schema.optional(Schema.String),
    }),
  ),
);

async function hasUnreadWakingInboxMessage(
  profileRoot: string,
  sessionId: string,
): Promise<boolean> {
  const directory = ["antigravity-acp", "brain", sessionId, ".system_generated", "messages"];
  const inbox = await antigravityManagedPath(profileRoot, directory, "directory");
  if (inbox === undefined) return false;
  const entries = await NodeFSP.readdir(inbox.path).catch(() => undefined);
  if (entries === undefined) return false;
  const messageNames = entries.filter((name) => name.endsWith(".json") && name !== "read.json");
  if (messageNames.length === 0 || messageNames.length > MAX_MESSAGE_FILES) return false;
  let readReceipts: Readonly<Record<string, boolean>> = {};
  if (entries.includes("read.json")) {
    const receiptFile = await antigravityManagedPath(
      profileRoot,
      [...directory, "read.json"],
      "file",
    );
    if (receiptFile === undefined || receiptFile.info.size > MAX_STEP_BYTES) return false;
    const rawReceipts = await NodeFSP.readFile(receiptFile.path, "utf8").catch(() => undefined);
    if (rawReceipts === undefined) return false;
    const decodedReceipts = decodeReadReceipts(rawReceipts);
    if (Option.isNone(decodedReceipts)) return false;
    readReceipts = decodedReceipts.value;
  }
  for (const name of messageNames) {
    const fileId = name.slice(0, -5);
    if (readReceipts[fileId] === true) continue;
    const file = await antigravityManagedPath(profileRoot, [...directory, name], "file");
    if (file === undefined || file.info.size > MAX_STEP_BYTES) continue;
    const raw = await NodeFSP.readFile(file.path, "utf8").catch(() => undefined);
    if (raw === undefined) continue;
    const decoded = decodeInboxPriorityMessage(raw);
    if (Option.isNone(decoded)) continue;
    if (decoded.value.id !== undefined && readReceipts[decoded.value.id] === true) continue;
    if (decoded.value.priority === HIGH_PRIORITY_MESSAGE) return true;
  }
  return false;
}

async function readExactRange(
  handle: NodeFSP.FileHandle,
  start: number,
  length: number,
): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(length);
  let totalRead = 0;
  while (totalRead < length) {
    const { bytesRead } = await handle.read(
      buffer,
      totalRead,
      length - totalRead,
      start + totalRead,
    );
    if (bytesRead === 0) break;
    totalRead += bytesRead;
  }
  return totalRead === length ? buffer : buffer.subarray(0, totalRead);
}

async function readLastTranscriptLine(
  profileRoot: string,
  sessionId: string,
): Promise<ParsedTranscriptLine | undefined> {
  const opened = await openManagedTranscript(profileRoot, sessionId);
  if (opened === undefined) return undefined;
  try {
    if (opened.size === 0) return undefined;
    let previousReadLength = 0;
    for (const byteCap of LAST_LINE_BYTE_CAPS) {
      const start = Math.max(0, opened.size - byteCap);
      const length = opened.size - start;
      if (length <= previousReadLength) break;
      previousReadLength = length;
      const buffer = await readExactRange(opened.handle, start, length);
      let end = buffer.length;
      while (end > 0 && (buffer[end - 1] === 0x0a || buffer[end - 1] === 0x0d)) {
        end -= 1;
      }
      if (end === 0) {
        if (start === 0) return undefined;
        continue;
      }
      const trimmed = buffer.subarray(0, end);
      const lastNewline = trimmed.lastIndexOf(0x0a);
      if (lastNewline === -1 && start > 0) continue;
      const lineBytes = trimmed.subarray(lastNewline + 1);
      if (lineBytes.length > MAX_TRANSCRIPT_LINE_BYTES) return undefined;
      return Option.getOrUndefined(decodeTranscriptLine(lineBytes.toString("utf8")));
    }
    return undefined;
  } finally {
    await opened.handle.close();
  }
}

/**
 * True when `agy` has a high-priority wake queued in the session's inbox or already dequeued as
 * the trailing `SYSTEM_MESSAGE` step in `transcript.jsonl` with no `PLANNER_RESPONSE` yet.
 * Fails closed when records are missing, linked, or unreadable.
 */
export const readAntigravityPendingReply = Effect.fn("readAntigravityPendingReply")(
  function* (input: { readonly profileDirectory: string; readonly sessionId: string }) {
    if (!ANTIGRAVITY_NATIVE_ID.test(input.sessionId)) return false;
    const read = async (): Promise<boolean> => {
      const profileRoot = await antigravityProfileRoot(input.profileDirectory);
      if (profileRoot === undefined) return false;
      if (await hasUnreadWakingInboxMessage(profileRoot, input.sessionId)) return true;
      const lastStep = await readLastTranscriptLine(profileRoot, input.sessionId);
      if (lastStep === undefined || lastStep.type !== "SYSTEM_MESSAGE") return false;
      return isWakingSystemMessage(lastStep.content);
    };
    return yield* Effect.tryPromise({
      try: read,
      catch: (cause) => new AntigravityChildWorkReadError({ cause }),
    }).pipe(Effect.orElseSucceed(() => false));
  },
);

const TERMINAL_DONE_PLANNER_STATUSES = new Set(["DONE", "COMPLETED", "FINISHED"]);
const TERMINAL_FAILED_PLANNER_STATUSES = new Set(["ERROR", "FAILED"]);
const TERMINAL_CANCELLED_PLANNER_STATUSES = new Set(["CANCELLED", "INTERRUPTED", "STOPPED"]);

interface DetachedTranscriptLastStep {
  readonly type: string;
  readonly status: string | undefined;
  readonly hasToolCalls: boolean;
  readonly content: string | undefined;
}

function isTerminalPlannerStatus(status: string | undefined): boolean {
  if (status === undefined) return false;
  const normalized = status.trim().toUpperCase();
  return (
    TERMINAL_DONE_PLANNER_STATUSES.has(normalized) ||
    TERMINAL_FAILED_PLANNER_STATUSES.has(normalized) ||
    TERMINAL_CANCELLED_PLANNER_STATUSES.has(normalized)
  );
}

function isActiveDetachedTranscriptStep(lastStep: DetachedTranscriptLastStep | undefined): boolean {
  if (lastStep === undefined) return false;
  if (lastStep.type === "PLANNER_RESPONSE") {
    return lastStep.hasToolCalls || !isTerminalPlannerStatus(lastStep.status);
  }
  if (lastStep.type === "GENERIC" || lastStep.type === "USER_INPUT") {
    return true;
  }
  if (lastStep.type === "SYSTEM_MESSAGE") {
    return isWakingSystemMessage(lastStep.content);
  }
  return false;
}

async function detachedChildTranscriptOutcome(
  profileRoot: string,
  childId: string,
  lastStep: DetachedTranscriptLastStep | undefined,
): Promise<AntigravityDetachedSubagentSettledStatus | undefined> {
  if (lastStep === undefined) return undefined;
  let settled: AntigravityDetachedSubagentSettledStatus | undefined;
  if (lastStep.type === "ERROR_MESSAGE") {
    settled = "failed";
  } else if (
    lastStep.type === "PLANNER_RESPONSE" &&
    lastStep.status !== undefined &&
    !lastStep.hasToolCalls
  ) {
    const status = lastStep.status.trim().toUpperCase();
    settled = TERMINAL_FAILED_PLANNER_STATUSES.has(status)
      ? "failed"
      : TERMINAL_CANCELLED_PLANNER_STATUSES.has(status)
        ? "cancelled"
        : TERMINAL_DONE_PLANNER_STATUSES.has(status)
          ? "completed"
          : undefined;
  }
  if (settled === undefined) return undefined;
  return (await hasUnreadWakingInboxMessage(profileRoot, childId)) ? undefined : settled;
}

const isTranscriptStepErrorStatus = (status: string | undefined): boolean => {
  const normalized = status?.trim().toUpperCase();
  return normalized === "ERROR" || normalized === "FAILED";
};

function snapshotStepStatus(
  status: string | undefined,
  hasError: boolean,
  outcome: AntigravityDetachedSubagentSettledStatus | undefined,
): "running" | "completed" | "failed" {
  if (hasError || isTranscriptStepErrorStatus(status)) return "failed";
  const normalized = status?.trim().toUpperCase();
  if (normalized === "DONE" || normalized === "COMPLETED" || normalized === "FINISHED") {
    return "completed";
  }
  if (outcome === "failed" || outcome === "cancelled") return "failed";
  if (outcome !== undefined) return "completed";
  return "running";
}

const stringArg = (args: unknown, key: string): string | undefined => {
  if (!Predicate.isObject(args) || Array.isArray(args)) return undefined;
  const value = args[key];
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

const firstStringArg = (args: unknown, keys: ReadonlyArray<string>): string | undefined => {
  for (const key of keys) {
    const value = stringArg(args, key);
    if (value !== undefined) return value;
  }
  return undefined;
};

const collapseWhitespace = (value: string): string => value.replace(/\s+/gu, " ");

function toolPathLabel(rawPath: string): string {
  const normalized = rawPath.replace(/[\\/]+$/u, "");
  if (normalized.length === 0) return rawPath;
  const slash = Math.max(normalized.lastIndexOf("/"), normalized.lastIndexOf("\\"));
  const base = slash === -1 ? normalized : normalized.slice(slash + 1);
  return base.length > 0 ? base : rawPath;
}

function formatDetachedToolTitle(name: string, args: unknown): string {
  switch (name) {
    case "read_file":
    case "view_file":
    case "client_view_file": {
      const target = firstStringArg(args, [
        "Path",
        "path",
        "AbsolutePath",
        "absolutePath",
        "TargetFile",
        "targetFile",
      ]);
      return target !== undefined ? `Read ${toolPathLabel(target)}` : name;
    }
    case "edit_file":
    case "replace_file_content":
    case "multi_replace_file_content": {
      const target = firstStringArg(args, [
        "Path",
        "path",
        "TargetFile",
        "targetFile",
        "AbsolutePath",
        "absolutePath",
      ]);
      return target !== undefined ? `Edit ${toolPathLabel(target)}` : name;
    }
    case "write_file":
    case "write_to_file": {
      const target = firstStringArg(args, [
        "Path",
        "path",
        "TargetFile",
        "targetFile",
        "AbsolutePath",
        "absolutePath",
      ]);
      return target !== undefined ? `Write ${toolPathLabel(target)}` : name;
    }
    case "run_command": {
      const summary = firstStringArg(args, ["toolSummary", "ToolSummary"]);
      if (summary !== undefined) return summary;
      const command = firstStringArg(args, ["CommandLine", "commandLine", "command"]);
      return command !== undefined
        ? `Run ${capText(collapseWhitespace(command), RUN_COMMAND_TITLE_CAP)}`
        : name;
    }
    case "grep_search": {
      const query = firstStringArg(args, ["Query", "query", "Pattern", "pattern"]);
      const searchPath = firstStringArg(args, [
        "SearchPath",
        "searchPath",
        "Path",
        "path",
        "DirectoryPath",
        "directoryPath",
      ]);
      if (query !== undefined && searchPath !== undefined) {
        return `Search ${capText(collapseWhitespace(query), RUN_COMMAND_TITLE_CAP)} in ${toolPathLabel(searchPath)}`;
      }
      if (query !== undefined) {
        return `Search ${capText(collapseWhitespace(query), RUN_COMMAND_TITLE_CAP)}`;
      }
      return searchPath !== undefined ? `Search ${toolPathLabel(searchPath)}` : name;
    }
    case "find_by_name": {
      const pattern = firstStringArg(args, ["Pattern", "pattern", "Query", "query"]);
      const dir = firstStringArg(args, [
        "SearchDirectory",
        "searchDirectory",
        "SearchPath",
        "searchPath",
        "DirectoryPath",
        "directoryPath",
        "Path",
        "path",
      ]);
      if (pattern !== undefined && dir !== undefined) {
        return `Find ${capText(collapseWhitespace(pattern), RUN_COMMAND_TITLE_CAP)} in ${toolPathLabel(dir)}`;
      }
      if (pattern !== undefined) {
        return `Find ${capText(collapseWhitespace(pattern), RUN_COMMAND_TITLE_CAP)}`;
      }
      return dir !== undefined ? `Find in ${toolPathLabel(dir)}` : name;
    }
    case "list_dir": {
      const dir = firstStringArg(args, [
        "DirectoryPath",
        "directoryPath",
        "Path",
        "path",
        "SearchPath",
        "searchPath",
      ]);
      return dir !== undefined ? `List ${toolPathLabel(dir)}` : name;
    }
    case "search_web": {
      const query = firstStringArg(args, ["query", "Query"]);
      return query !== undefined
        ? `Search web: ${capText(collapseWhitespace(query), RUN_COMMAND_TITLE_CAP)}`
        : "Search web";
    }
    case "read_url_content": {
      const url = firstStringArg(args, ["Url", "url"]);
      return url !== undefined
        ? `Read ${capText(collapseWhitespace(url), RUN_COMMAND_TITLE_CAP)}`
        : name;
    }
    case "send_message":
      return "Send message";
    default:
      return name;
  }
}

function buildDetachedSubagentSnapshot(input: {
  readonly childId: string;
  readonly lines: ReadonlyArray<ParsedTranscriptLine | null>;
  readonly model: string | null;
  readonly reportContent: string | undefined;
  readonly outcome: AntigravityDetachedSubagentSettledStatus | undefined;
  readonly title?: string | undefined;
  readonly prompt?: string | undefined;
}): AntigravityDetachedSubagentSnapshot {
  const { childId, lines, model, reportContent, outcome, title, prompt } = input;
  const items: Array<AntigravityDetachedSubagentHistoryItem> = [];
  let lastPlannerContent: string | undefined;

  for (let index = 0; index < lines.length; index += 1) {
    const step = lines[index];
    // Only PLANNER_RESPONSE steps carry assistant replies and tool calls; unpaired GENERIC steps
    // are orphaned tool results (for example after tail truncation) and must never become replies.
    if (step === null || step === undefined || step.type !== "PLANNER_RESPONSE") continue;
    const createdAt = step.created_at ?? null;
    const stepHasError =
      nonEmptyTrimmed(step.error) !== undefined || isTranscriptStepErrorStatus(step.status);
    const stepStatus = snapshotStepStatus(step.status, stepHasError, outcome);
    if (nonEmptyTrimmed(step.thinking) !== undefined) {
      items.push({
        kind: "reasoning",
        key: `${childId}:step:${step.step_index}:thinking`,
        text: capText(step.thinking!, STEP_TEXT_CAP),
        status: stepStatus,
        createdAt,
      });
    }
    const calls = step.tool_calls ?? [];
    const nextGeneric: Array<ParsedTranscriptLine> = [];
    for (
      let scan = index + 1;
      scan < lines.length && nextGeneric.length < calls.length;
      scan += 1
    ) {
      const candidate = lines[scan];
      if (candidate === null || candidate === undefined || candidate.type !== "GENERIC") break;
      nextGeneric.push(candidate);
    }
    for (let callIndex = 0; callIndex < calls.length; callIndex += 1) {
      const call = calls[callIndex]!;
      const parsedArgs = toolArguments(call.args);
      const gen = nextGeneric[callIndex];
      const genHasError =
        nonEmptyTrimmed(gen?.error) !== undefined || isTranscriptStepErrorStatus(gen?.status);
      const toolStatus: "running" | "completed" | "failed" =
        genHasError || isTranscriptStepErrorStatus(step.status)
          ? "failed"
          : gen !== undefined
            ? "completed"
            : outcome === "failed" || outcome === "cancelled"
              ? "failed"
              : outcome !== undefined
                ? "completed"
                : "running";
      const rawOutput = nonEmptyTrimmed(gen?.error) ?? gen?.content ?? null;
      const cleanedOutput =
        typeof rawOutput === "string" ? stripAntigravityToolOutputTimestamps(rawOutput) : rawOutput;
      const output =
        typeof cleanedOutput === "string" ? capText(cleanedOutput, STEP_TEXT_CAP) : cleanedOutput;
      items.push({
        kind: "tool",
        key: `${childId}:step:${step.step_index}:tool:${callIndex}`,
        toolName: call.name,
        title: formatDetachedToolTitle(call.name, parsedArgs),
        input: parsedArgs,
        output,
        status: toolStatus,
        createdAt: gen?.created_at ?? createdAt,
      });
    }
    if (nonEmptyTrimmed(step.content) !== undefined) {
      lastPlannerContent = step.content!;
    }
    const assistantText = nonEmptyTrimmed(step.content) ?? nonEmptyTrimmed(step.error);
    if (assistantText !== undefined) {
      items.push({
        kind: "assistant",
        key: `${childId}:step:${step.step_index}:assistant`,
        text: capText(assistantText, STEP_TEXT_CAP),
        status: stepStatus,
        createdAt,
      });
    }
  }

  const rawResult = reportContent ?? lastPlannerContent;
  return {
    model,
    result: rawResult !== undefined ? capText(rawResult, STEP_TEXT_CAP) : null,
    items,
    ...(title !== undefined ? { title } : {}),
    ...(prompt !== undefined ? { prompt } : {}),
  };
}

function finalizeNativeDetachedSubagentSnapshot(input: {
  readonly native: NativeAntigravityScanResult;
  readonly reportContent: string | undefined;
  readonly outcome: AntigravityDetachedSubagentSettledStatus | undefined;
  readonly title?: string | undefined;
  readonly prompt?: string | undefined;
}): AntigravityDetachedSubagentSnapshot {
  const { native, reportContent, outcome, title, prompt } = input;
  const items: Array<AntigravityDetachedSubagentHistoryItem> = native.items.map((item) => {
    if (item.kind === "tool") {
      const status: "running" | "completed" | "failed" =
        item.hasError ||
        isTranscriptStepErrorStatus(item.genStatus ?? undefined) ||
        isTranscriptStepErrorStatus(item.stepStatus ?? undefined)
          ? "failed"
          : item.hasGen
            ? "completed"
            : outcome === "failed" || outcome === "cancelled"
              ? "failed"
              : outcome !== undefined
                ? "completed"
                : "running";
      return {
        kind: "tool",
        key: item.key,
        toolName: item.toolName,
        title: item.title,
        input: item.input,
        output: item.output,
        status,
        createdAt: item.createdAt,
      };
    }
    const status = snapshotStepStatus(item.rawStatus ?? undefined, item.hasError, outcome);
    return {
      kind: item.kind,
      key: item.key,
      text: item.text,
      status,
      createdAt: item.createdAt,
    };
  });
  const rawResult = reportContent ?? native.lastPlannerContent ?? undefined;
  return {
    model: native.model,
    result: rawResult !== undefined ? capText(rawResult, STEP_TEXT_CAP) : null,
    items,
    ...(title !== undefined ? { title } : {}),
    ...(prompt !== undefined ? { prompt } : {}),
  };
}

function detachedSubagentStateOutcome(
  state: string | undefined,
): AntigravityDetachedSubagentSettledStatus | undefined {
  if (state === undefined) return undefined;
  const normalized = state.trim().toUpperCase();
  if (normalized === "SUBAGENT_STATE_ALIVE" || normalized === "SUBAGENT_STATE_RUNNING") {
    return undefined;
  }
  if (
    normalized === "SUBAGENT_STATE_KILLED" ||
    normalized === "SUBAGENT_STATE_CANCELLED" ||
    normalized === "SUBAGENT_STATE_INTERRUPTED" ||
    normalized === "SUBAGENT_STATE_STOPPED"
  ) {
    return "cancelled";
  }
  if (normalized === "SUBAGENT_STATE_FAILED" || normalized === "SUBAGENT_STATE_ERROR") {
    return "failed";
  }
  if (
    normalized === "SUBAGENT_STATE_COMPLETED" ||
    normalized === "SUBAGENT_STATE_DONE" ||
    normalized === "SUBAGENT_STATE_FINISHED"
  ) {
    return "completed";
  }
  return "idle";
}

const SETTLED_STATUS_RANK: Readonly<Record<AntigravityDetachedSubagentSettledStatus, number>> = {
  completed: 0,
  idle: 1,
  cancelled: 2,
  failed: 3,
};

function mergeSettledStatus(
  left: AntigravityDetachedSubagentSettledStatus,
  right: AntigravityDetachedSubagentSettledStatus,
): AntigravityDetachedSubagentSettledStatus {
  return SETTLED_STATUS_RANK[right] > SETTLED_STATUS_RANK[left] ? right : left;
}

const EMPTY_DETACHED_STATUSES: AntigravityDetachedSubagentStatuses = {
  running: [],
  settled: new Map(),
  snapshots: new Map(),
};

const DETACHED_CHILD_IO_CONCURRENCY = 16;
const MAX_CHILD_LAUNCH_CACHE_ENTRIES = 2048;
const MAX_TRANSCRIPT_SCAN_CACHE_ENTRIES = 128;

class BoundedLruCache<K, V> {
  private readonly entries = new Map<K, V>();
  private readonly maxEntries: number;

  constructor(maxEntries: number) {
    this.maxEntries = maxEntries;
  }

  get(key: K): V | undefined {
    const value = this.entries.get(key);
    if (value === undefined) return undefined;
    this.entries.delete(key);
    this.entries.set(key, value);
    return value;
  }

  set(key: K, value: V): void {
    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(key, value);
  }
}

interface CachedDetachedLaunch {
  readonly taskId: string;
  readonly toolName: string;
  readonly argumentsJson: string | undefined;
  readonly content: string | undefined;
}

interface TranscriptFileFingerprint {
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  readonly ino: number;
}

const sameTranscriptFingerprint = (
  left: TranscriptFileFingerprint,
  right: TranscriptFileFingerprint,
): boolean =>
  left.size === right.size &&
  left.mtimeMs === right.mtimeMs &&
  left.ctimeMs === right.ctimeMs &&
  left.ino === right.ino;

const detachedChildLaunchCache = new BoundedLruCache<string, ReadonlyArray<CachedDetachedLaunch>>(
  MAX_CHILD_LAUNCH_CACHE_ENTRIES,
);
const detachedNativeScanCache = new BoundedLruCache<
  string,
  { readonly fingerprint: TranscriptFileFingerprint; readonly scan: NativeAntigravityScanResult }
>(MAX_TRANSCRIPT_SCAN_CACHE_ENTRIES);
const detachedTsScanCache = new BoundedLruCache<
  string,
  { readonly fingerprint: TranscriptFileFingerprint; readonly tail: ChildTranscriptTail }
>(MAX_TRANSCRIPT_SCAN_CACHE_ENTRIES);

async function mapBounded<T, R>(
  items: ReadonlyArray<T>,
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<Array<R>> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, limit), items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const index = nextIndex;
        nextIndex += 1;
        results[index] = await fn(items[index]!, index);
      }
    }),
  );
  return results;
}

/**
 * Inspects detached agy 1.5 children on disk for `toolCallIds`, separating tasks still working
 * from tasks positively observed as settled. Unseen task ids appear in neither collection so
 * mid-turn polling does not prematurely settle a newly launched child before disk flush.
 */
export const readAntigravityDetachedSubagentStatuses = Effect.fn(
  "readAntigravityDetachedSubagentStatuses",
)(function* (input: {
  readonly profileDirectory: string;
  readonly rootSessionId: string;
  readonly toolCallIds: ReadonlyArray<string>;
}) {
  if (!ANTIGRAVITY_NATIVE_ID.test(input.rootSessionId) || input.toolCallIds.length === 0) {
    return EMPTY_DETACHED_STATUSES;
  }
  const wanted = new Set(input.toolCallIds);
  const read = async (): Promise<AntigravityDetachedSubagentStatuses> => {
    const profileRoot = await antigravityProfileRoot(input.profileDirectory);
    const childIds =
      profileRoot === undefined
        ? undefined
        : await listDetachedChildIds(profileRoot, input.rootSessionId);
    if (profileRoot === undefined || childIds === undefined) return EMPTY_DETACHED_STATUSES;
    const [parentInbox, swarmMembers] = await Promise.all([
      readInbox(profileRoot, input.rootSessionId),
      readDiskSwarmMembersByConversationId(profileRoot, input.rootSessionId),
    ]);
    const reported = new Set<string>();
    const reportByChildId = new Map<
      string,
      { readonly content: string; readonly timestampMs: number; readonly fileName: string }
    >();
    for (const message of parentInbox) {
      reported.add(message.sender);
      if (nonEmptyTrimmed(message.content) !== undefined) {
        const existing = reportByChildId.get(message.sender);
        if (
          existing === undefined ||
          message.timestampMs > existing.timestampMs ||
          (message.timestampMs === existing.timestampMs && message.fileName >= existing.fileName)
        ) {
          reportByChildId.set(message.sender, {
            content: message.content!,
            timestampMs: message.timestampMs,
            fileName: message.fileName,
          });
        }
      }
    }
    const atWork = new Set<string>();
    const settled = new Map<string, AntigravityDetachedSubagentSettledStatus>();
    const snapshotsByTask = new Map<
      string,
      Array<{
        readonly childId: string;
        readonly sortName: string | undefined;
        readonly snapshot: AntigravityDetachedSubagentSnapshot;
      }>
    >();
    const scannedChildren = await mapBounded(
      childIds,
      DETACHED_CHILD_IO_CONCURRENCY,
      async (childId) => {
        const launchCacheKey = `${profileRoot}\0${input.rootSessionId}\0${childId}`;
        let launches = detachedChildLaunchCache.get(launchCacheKey);
        if (launches === undefined) {
          const childMessages = await readInbox(profileRoot, childId);
          const seenTaskIds = new Set<string>();
          const found: Array<CachedDetachedLaunch> = [];
          for (const message of childMessages) {
            const launch = detachedLaunchCall(message, input.rootSessionId);
            if (launch !== undefined && !seenTaskIds.has(launch.id)) {
              seenTaskIds.add(launch.id);
              found.push({
                taskId: launch.id,
                toolName: launch.name,
                argumentsJson: launch.argumentsJson ?? undefined,
                content: message.content,
              });
            }
          }
          if (found.length > 0) {
            detachedChildLaunchCache.set(launchCacheKey, found);
          }
          launches = found;
        }
        const matchedLaunches = launches.filter((launch) => wanted.has(launch.taskId));
        if (matchedLaunches.length === 0) return undefined;
        // Containment and symlink checks stay authoritative in Node before batching to Rust.
        const transcriptFile = await antigravityManagedPath(
          profileRoot,
          ["antigravity-acp", "brain", childId, ".system_generated", "logs", "transcript.jsonl"],
          "file",
        );
        const fingerprint: TranscriptFileFingerprint | undefined =
          transcriptFile === undefined
            ? undefined
            : {
                size: transcriptFile.info.size,
                mtimeMs: transcriptFile.info.mtimeMs,
                ctimeMs: transcriptFile.info.ctimeMs,
                ino: transcriptFile.info.ino,
              };
        return {
          childId,
          matchedLaunches,
          transcriptPath: transcriptFile?.path,
          fingerprint,
        };
      },
    );
    const matchedChildren = scannedChildren.filter(
      (entry): entry is NonNullable<typeof entry> => entry !== undefined,
    );

    const nativeAvailable = resolveTranscriptScannerBinaryPath() !== null;
    const cachedNativeByChild = new Map<string, NativeAntigravityScanResult>();
    const nativeRequests: Array<NativeAntigravityFileRequest> = [];
    const nativeIndexByChild = new Map<string, number>();
    if (nativeAvailable) {
      for (const entry of matchedChildren) {
        if (entry.transcriptPath === undefined || entry.fingerprint === undefined) continue;
        const cached = detachedNativeScanCache.get(entry.transcriptPath);
        if (
          cached !== undefined &&
          sameTranscriptFingerprint(cached.fingerprint, entry.fingerprint)
        ) {
          cachedNativeByChild.set(entry.childId, cached.scan);
          continue;
        }
        nativeIndexByChild.set(entry.childId, nativeRequests.length);
        nativeRequests.push({
          childId: entry.childId,
          path: entry.transcriptPath,
          maxScanBytes: MAX_SCAN_BYTES,
          stepTextCap: STEP_TEXT_CAP,
        });
      }
    }
    const nativeResults =
      nativeRequests.length > 0 ? await nativeScanAntigravityBatch(nativeRequests) : [];

    const resolvedChildren = await mapBounded(
      matchedChildren,
      DETACHED_CHILD_IO_CONCURRENCY,
      async ({ childId, matchedLaunches, transcriptPath, fingerprint }) => {
        const swarmMember = swarmMembers.get(childId);
        const subagent = await readDetachedSubagent(profileRoot, input.rootSessionId, childId);
        let outcome: AntigravityDetachedSubagentSettledStatus | undefined =
          swarmMember?.settled ?? detachedSubagentStateOutcome(subagent?.state ?? undefined);

        let nativeScan = cachedNativeByChild.get(childId);
        if (nativeScan === undefined) {
          const nativeIndex = nativeIndexByChild.get(childId);
          const nativeCandidate =
            nativeResults !== null && nativeIndex !== undefined
              ? nativeResults[nativeIndex]
              : undefined;
          if (nativeCandidate?.ok === true) {
            nativeScan = nativeCandidate;
            if (transcriptPath !== undefined && fingerprint !== undefined) {
              detachedNativeScanCache.set(transcriptPath, { fingerprint, scan: nativeCandidate });
            }
          }
        }

        let transcriptTail: ChildTranscriptTail | undefined;
        if (nativeScan === undefined && transcriptPath !== undefined && fingerprint !== undefined) {
          const cachedTail = detachedTsScanCache.get(transcriptPath);
          if (
            cachedTail !== undefined &&
            sameTranscriptFingerprint(cachedTail.fingerprint, fingerprint)
          ) {
            transcriptTail = cachedTail.tail;
          } else {
            transcriptTail = await readChildTranscriptTail(
              profileRoot,
              childId,
              MAX_SCAN_BYTES,
              undefined,
              { compact: true },
            ).catch(() => undefined);
            if (transcriptTail !== undefined) {
              detachedTsScanCache.set(transcriptPath, { fingerprint, tail: transcriptTail });
            }
          }
        }

        const lastStep: DetachedTranscriptLastStep | undefined =
          nativeScan !== undefined
            ? nativeScan.lastStep === null
              ? undefined
              : {
                  type: nativeScan.lastStep.type,
                  status: nativeScan.lastStep.status ?? undefined,
                  hasToolCalls: nativeScan.lastStep.hasToolCalls,
                  content: nativeScan.lastStep.content ?? undefined,
                }
            : transcriptTail?.lastStep === undefined
              ? undefined
              : {
                  type: transcriptTail.lastStep.type,
                  status: transcriptTail.lastStep.status,
                  hasToolCalls: (transcriptTail.lastStep.tool_calls?.length ?? 0) > 0,
                  content: transcriptTail.lastStep.content,
                };

        const transcriptActive = isActiveDetachedTranscriptStep(lastStep);
        if (outcome === undefined && swarmMember?.working !== true && !transcriptActive) {
          if (reported.has(childId)) {
            if (!(await hasUnreadWakingInboxMessage(profileRoot, childId))) {
              const transcriptOutcome = await detachedChildTranscriptOutcome(
                profileRoot,
                childId,
                lastStep,
              );
              outcome =
                transcriptOutcome === "failed" || transcriptOutcome === "cancelled"
                  ? transcriptOutcome
                  : swarmMember === undefined
                    ? "completed"
                    : "idle";
            }
          } else {
            outcome = await detachedChildTranscriptOutcome(profileRoot, childId, lastStep);
          }
        }

        const reportContent = reportByChildId.get(childId)?.content;
        const descriptorRole = subagent?.subagentDescriptor?.role ?? undefined;
        const perTask = matchedLaunches.map((launch) => {
          const metadata = resolveDetachedLaunchMetadata({
            toolName: launch.toolName,
            argumentsJson: launch.argumentsJson,
            content: launch.content,
            descriptorRole,
            swarmMember,
          });
          const title =
            metadata.role !== undefined ? capText(metadata.role.trim(), STEP_TEXT_CAP) : undefined;
          const prompt =
            metadata.prompt !== undefined
              ? capText(metadata.prompt.trim(), STEP_TEXT_CAP)
              : undefined;
          const snapshot =
            nativeScan !== undefined
              ? finalizeNativeDetachedSubagentSnapshot({
                  native: nativeScan,
                  reportContent,
                  outcome,
                  title,
                  prompt,
                })
              : buildDetachedSubagentSnapshot({
                  childId,
                  lines: transcriptTail?.lines ?? [],
                  model: transcriptTail?.model ?? null,
                  reportContent,
                  outcome,
                  title,
                  prompt,
                });
          return { taskId: launch.taskId, sortName: metadata.sortName, snapshot };
        });

        return { childId, perTask, outcome };
      },
    );

    for (const { childId, perTask, outcome } of resolvedChildren) {
      for (const { taskId, sortName, snapshot } of perTask) {
        const taskSnapshots = snapshotsByTask.get(taskId) ?? [];
        taskSnapshots.push({ childId, sortName, snapshot });
        snapshotsByTask.set(taskId, taskSnapshots);
        if (outcome === undefined) {
          atWork.add(taskId);
          settled.delete(taskId);
        } else if (!atWork.has(taskId)) {
          const previous = settled.get(taskId);
          settled.set(
            taskId,
            previous === undefined ? outcome : mergeSettledStatus(previous, outcome),
          );
        }
      }
    }
    const snapshots = new Map<string, AntigravityDetachedSubagentSnapshot>();
    for (const [taskId, entries] of snapshotsByTask) {
      if (entries.length === 1) {
        snapshots.set(taskId, entries[0]!.snapshot);
        continue;
      }
      const sorted = [...entries].sort(
        (left, right) =>
          (left.sortName ?? left.snapshot.title ?? left.childId).localeCompare(
            right.sortName ?? right.snapshot.title ?? right.childId,
            undefined,
            { numeric: true },
          ) || left.childId.localeCompare(right.childId),
      );
      const models = new Set(
        sorted.flatMap((entry) => (entry.snapshot.model === null ? [] : [entry.snapshot.model])),
      );
      const results = sorted.flatMap((entry) =>
        entry.snapshot.result === null ? [] : [entry.snapshot.result],
      );
      const titles = sorted.flatMap((entry) =>
        entry.snapshot.title !== undefined ? [entry.snapshot.title] : [],
      );
      const prompts = sorted.flatMap((entry) => {
        if (entry.snapshot.title !== undefined && entry.snapshot.prompt !== undefined) {
          return [`${entry.snapshot.title}\n${entry.snapshot.prompt}`];
        }
        const single = entry.snapshot.prompt ?? entry.snapshot.title;
        return single !== undefined ? [single] : [];
      });
      snapshots.set(taskId, {
        model: models.size === 1 ? [...models][0]! : null,
        result: results.length > 0 ? capText(results.join("\n\n"), STEP_TEXT_CAP) : null,
        items: sorted.flatMap((entry) => entry.snapshot.items),
        ...(titles.length > 0 ? { title: capText(titles.join(", "), STEP_TEXT_CAP) } : {}),
        ...(prompts.length > 0 ? { prompt: capText(prompts.join("\n\n"), STEP_TEXT_CAP) } : {}),
      });
    }
    return { running: [...atWork], settled, snapshots };
  };
  return yield* Effect.tryPromise({
    try: read,
    catch: (cause) => new AntigravityChildWorkReadError({ cause }),
  }).pipe(Effect.orElseSucceed(() => EMPTY_DETACHED_STATUSES));
});

/**
 * agy 1.5 children outlive their `invoke_subagent` call and the agent reports no end for them:
 * a child is done, or waits for guidance, once its message is in the parent's inbox, its record
 * says it stopped, or its transcript ends at a completed reply with no unread wake. Returns the
 * launching tool call ids of children still working; none when the records prove nothing.
 */
export const readAntigravityChildrenAtWork = Effect.fn("readAntigravityChildrenAtWork")(
  function* (input: {
    readonly profileDirectory: string;
    readonly rootSessionId: string;
    readonly toolCallIds: ReadonlyArray<string>;
  }) {
    return (yield* readAntigravityDetachedSubagentStatuses(input)).running;
  },
);
