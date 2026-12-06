import {
  IsoDateTime,
  PROJECT_MEMORY_MAX_CHARS,
  ProjectId,
  type ProjectMemoryEntry,
  ProjectMemoryError,
  type ProjectMemoryUpdatedBy,
} from "@zerocode/contracts";
import * as NodeSqliteClient from "@zerocode/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

const ProjectMemoryRow = Schema.Struct({
  projectId: ProjectId,
  content: Schema.String,
  updatedAt: IsoDateTime,
  updatedBy: Schema.Literals(["user", "agent"]),
});

const ProjectIdList = Schema.fromJsonString(Schema.Array(ProjectId));

// Block prompt-injection directives and structural XML breaks before storing memory.
const PROMPT_INJECTION_PATTERNS: ReadonlyArray<{
  readonly label: string;
  readonly pattern: RegExp;
}> = [
  {
    label: "prompt-override directive",
    pattern:
      /\b(?:ignore|disregard|forget)\s+(?:all\s+)?(?:previous|prior|above|system)\s+instructions?\b/i,
  },
  {
    label: "system prompt override",
    pattern: /\b(?:override|replace)\s+(?:the\s+)?system\s+prompt\b/i,
  },
  {
    label: "reserved prompt XML tag",
    pattern: /<\/?(?:project_memory|workspace_folders|runtime_info|pull_request_linking|system)\b/i,
  },
  {
    label: "invisible unicode control characters",
    pattern: /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/,
  },
];

// Refuse raw secrets/credentials so project memory stays safe to inject into prompts.
const SECRET_PATTERNS: ReadonlyArray<{
  readonly label: string;
  readonly pattern: RegExp;
}> = [
  {
    label: "private key block",
    pattern: /-----BEGIN\s+(?:[A-Z0-9 ]+\s+)?PRIVATE KEY-----/,
  },
  {
    label: "OpenAI/Anthropic API key",
    pattern: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}\b/,
  },
  {
    label: "GitHub token",
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{30,}\b/,
  },
  {
    label: "AWS access key",
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  },
  {
    label: "Slack token",
    pattern: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/,
  },
  {
    label: "Google API key",
    pattern: /\bAIza[0-9A-Za-z_-]{35}\b/,
  },
];

function validateMemoryContent(
  projectId: ProjectId,
  rawContent: string,
): Effect.Effect<string, ProjectMemoryError> {
  const normalized = rawContent.replace(/\r\n?/g, "\n").trim();
  const charCount = Array.from(normalized).length;
  if (charCount > PROJECT_MEMORY_MAX_CHARS) {
    return Effect.fail(
      new ProjectMemoryError({
        projectId,
        reason: "too_long",
        detail: `Project memory exceeds the ${PROJECT_MEMORY_MAX_CHARS.toLocaleString("en-US")}-character limit (${charCount.toLocaleString("en-US")} characters). Condense or remove older notes first.`,
      }),
    );
  }
  for (const { label, pattern } of PROMPT_INJECTION_PATTERNS) {
    if (pattern.test(normalized)) {
      return Effect.fail(
        new ProjectMemoryError({
          projectId,
          reason: "unsafe_content",
          detail: `Project memory rejected: contains disallowed ${label}.`,
        }),
      );
    }
  }
  for (const { label, pattern } of SECRET_PATTERNS) {
    if (pattern.test(normalized)) {
      return Effect.fail(
        new ProjectMemoryError({
          projectId,
          reason: "unsafe_content",
          detail: `Project memory rejected: appears to contain a ${label}. Do not store credentials or tokens in project memory.`,
        }),
      );
    }
  }
  return Effect.succeed(normalized);
}

/**
 * Normalizes typography (curly quotes, em/en dashes, NBSP, runs of horizontal spaces) while
 * recording the original index span of every normalized character so patches map back cleanly.
 */
function normalizeTypographyWithMap(text: string): {
  readonly normalized: string;
  readonly startOf: ReadonlyArray<number>;
  readonly endOf: ReadonlyArray<number>;
} {
  let normalized = "";
  const startOf: Array<number> = [];
  const endOf: Array<number> = [];
  let index = 0;
  while (index < text.length) {
    const ch = text[index]!;
    if (ch === " " || ch === "\t" || ch === "\u00A0") {
      const start = index;
      while (
        index < text.length &&
        (text[index] === " " || text[index] === "\t" || text[index] === "\u00A0")
      ) {
        index += 1;
      }
      normalized += " ";
      startOf.push(start);
      endOf.push(index);
      continue;
    }
    const code = ch.charCodeAt(0);
    const mapped =
      code === 0x2018 || code === 0x2019
        ? "'"
        : code === 0x201c || code === 0x201d
          ? '"'
          : code === 0x2013 || code === 0x2014
            ? "-"
            : ch;
    normalized += mapped;
    startOf.push(index);
    endOf.push(index + 1);
    index += 1;
  }
  return { normalized, startOf, endOf };
}

function findUniqueMatchRange(
  projectId: ProjectId,
  haystack: string,
  needle: string,
): Effect.Effect<{ readonly start: number; readonly end: number }, ProjectMemoryError> {
  if (needle.length === 0) {
    return Effect.fail(
      new ProjectMemoryError({
        projectId,
        reason: "invalid_request",
        detail: "oldText must not be empty.",
      }),
    );
  }
  const exactIndex = haystack.indexOf(needle);
  if (exactIndex !== -1) {
    const secondExact = haystack.indexOf(needle, exactIndex + 1);
    if (secondExact !== -1) {
      return Effect.fail(
        new ProjectMemoryError({
          projectId,
          reason: "match_ambiguous",
          detail:
            "oldText matched multiple locations in project memory. Provide a more specific snippet.",
        }),
      );
    }
    return Effect.succeed({ start: exactIndex, end: exactIndex + needle.length });
  }

  const hay = normalizeTypographyWithMap(haystack);
  const target = normalizeTypographyWithMap(needle).normalized;
  if (target.length === 0) {
    return Effect.fail(
      new ProjectMemoryError({
        projectId,
        reason: "invalid_request",
        detail: "oldText must contain non-empty text.",
      }),
    );
  }
  const fuzzyIndex = hay.normalized.indexOf(target);
  if (fuzzyIndex === -1) {
    return Effect.fail(
      new ProjectMemoryError({
        projectId,
        reason: "match_not_found",
        detail: "Could not find oldText in project memory. Read the current memory first.",
      }),
    );
  }
  const secondFuzzy = hay.normalized.indexOf(target, fuzzyIndex + 1);
  if (secondFuzzy !== -1) {
    return Effect.fail(
      new ProjectMemoryError({
        projectId,
        reason: "match_ambiguous",
        detail:
          "oldText matched multiple locations in project memory. Provide a more specific snippet.",
      }),
    );
  }
  const start = hay.startOf[fuzzyIndex]!;
  const end = hay.endOf[fuzzyIndex + target.length - 1]!;
  return Effect.succeed({ start, end });
}

function emptyEntry(projectId: ProjectId): ProjectMemoryEntry {
  return {
    projectId,
    content: "",
    updatedAt: null,
    updatedBy: null,
    charCount: 0,
    maxChars: PROJECT_MEMORY_MAX_CHARS,
  };
}

function toEntry(row: typeof ProjectMemoryRow.Type): ProjectMemoryEntry {
  return {
    projectId: row.projectId,
    content: row.content,
    updatedAt: row.updatedAt,
    updatedBy: row.updatedBy,
    charCount: Array.from(row.content).length,
    maxChars: PROJECT_MEMORY_MAX_CHARS,
  };
}

export type ProjectMemoryMutation =
  | {
      readonly projectId: ProjectId;
      readonly action: "set";
      readonly content: string;
      readonly updatedBy: ProjectMemoryUpdatedBy;
    }
  | {
      readonly projectId: ProjectId;
      readonly action: "add";
      readonly content: string;
      readonly updatedBy: ProjectMemoryUpdatedBy;
    }
  | {
      readonly projectId: ProjectId;
      readonly action: "patch";
      readonly oldText: string;
      readonly content: string;
      readonly updatedBy: ProjectMemoryUpdatedBy;
    }
  | {
      readonly projectId: ProjectId;
      readonly action: "remove";
      readonly oldText: string;
      readonly updatedBy: ProjectMemoryUpdatedBy;
    };

export class ProjectMemoryService extends Context.Service<
  ProjectMemoryService,
  {
    readonly get: (projectId: ProjectId) => Effect.Effect<ProjectMemoryEntry, ProjectMemoryError>;
    readonly getMany: (
      projectIds: ReadonlyArray<ProjectId>,
    ) => Effect.Effect<ReadonlyMap<ProjectId, ProjectMemoryEntry>, ProjectMemoryError>;
    readonly set: (input: {
      readonly projectId: ProjectId;
      readonly content: string;
      readonly updatedBy: ProjectMemoryUpdatedBy;
    }) => Effect.Effect<ProjectMemoryEntry, ProjectMemoryError>;
    readonly mutate: (
      input: ProjectMemoryMutation,
    ) => Effect.Effect<ProjectMemoryEntry, ProjectMemoryError>;
  }
>()("zerocode/project/ProjectMemoryService") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const findOne = SqlSchema.findOneOption({
    Request: Schema.Struct({ projectId: ProjectId }),
    Result: ProjectMemoryRow,
    execute: ({ projectId }) => sql`
      SELECT
        project_id AS "projectId",
        content,
        updated_at AS "updatedAt",
        updated_by AS "updatedBy"
      FROM project_memories
      WHERE project_id = ${projectId}
    `,
  });

  const findMany = SqlSchema.findAll({
    Request: Schema.Struct({ projectIds: ProjectIdList }),
    Result: ProjectMemoryRow,
    execute: ({ projectIds }) => sql`
      SELECT
        project_id AS "projectId",
        content,
        updated_at AS "updatedAt",
        updated_by AS "updatedBy"
      FROM project_memories
      WHERE project_id IN (SELECT value FROM json_each(${projectIds}))
    `,
  });

  const storageError = (projectId: ProjectId | undefined, detail: string) => (cause: unknown) =>
    new ProjectMemoryError({
      ...(projectId === undefined ? {} : { projectId }),
      reason: "storage_error",
      detail,
      cause,
    });

  const get = Effect.fn("ProjectMemoryService.get")(function* (projectId: ProjectId) {
    const row = yield* findOne({ projectId }).pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(storageError(projectId, "Failed to read project memory.")),
    );
    return row._tag === "Some" ? toEntry(row.value) : emptyEntry(projectId);
  });

  const getMany = Effect.fn("ProjectMemoryService.getMany")(function* (
    projectIds: ReadonlyArray<ProjectId>,
  ) {
    const uniqueIds = [...new Set(projectIds)];
    if (uniqueIds.length === 0) {
      return new Map<ProjectId, ProjectMemoryEntry>();
    }
    const rows = yield* findMany({ projectIds: uniqueIds }).pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(storageError(undefined, "Failed to read project memories.")),
    );
    const byId = new Map<ProjectId, ProjectMemoryEntry>(
      uniqueIds.map((id) => [id, emptyEntry(id)] as const),
    );
    for (const row of rows) {
      byId.set(row.projectId, toEntry(row));
    }
    return byId;
  });

  const set = Effect.fn("ProjectMemoryService.set")(function* (input: {
    readonly projectId: ProjectId;
    readonly content: string;
    readonly updatedBy: ProjectMemoryUpdatedBy;
  }) {
    const sanitized = yield* validateMemoryContent(input.projectId, input.content);
    if (sanitized.length === 0) {
      yield* sql`
        DELETE FROM project_memories WHERE project_id = ${input.projectId}
      `.pipe(Effect.mapError(storageError(input.projectId, "Failed to clear project memory.")));
      return emptyEntry(input.projectId);
    }
    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      INSERT INTO project_memories (project_id, content, updated_at, updated_by)
      VALUES (${input.projectId}, ${sanitized}, ${updatedAt}, ${input.updatedBy})
      ON CONFLICT(project_id) DO UPDATE SET
        content = excluded.content,
        updated_at = excluded.updated_at,
        updated_by = excluded.updated_by
    `.pipe(Effect.mapError(storageError(input.projectId, "Failed to save project memory.")));
    return {
      projectId: input.projectId,
      content: sanitized,
      updatedAt,
      updatedBy: input.updatedBy,
      charCount: Array.from(sanitized).length,
      maxChars: PROJECT_MEMORY_MAX_CHARS,
    } satisfies ProjectMemoryEntry;
  });

  const mutate = Effect.fn("ProjectMemoryService.mutate")(function* (input: ProjectMemoryMutation) {
    if (input.action === "set") {
      return yield* set({
        projectId: input.projectId,
        content: input.content,
        updatedBy: input.updatedBy,
      });
    }
    const current = yield* get(input.projectId);
    if (input.action === "add") {
      const addition = input.content.replace(/\r\n?/g, "\n").trim();
      if (addition.length === 0) {
        return yield* new ProjectMemoryError({
          projectId: input.projectId,
          reason: "invalid_request",
          detail: "content must not be empty when adding to project memory.",
        });
      }
      const existingLines = current.content
        .split("\n")
        .map((line) => normalizeTypographyWithMap(line.trim()).normalized)
        .filter((line) => line.length > 0);
      const normalizedAddition = normalizeTypographyWithMap(addition).normalized;
      if (existingLines.includes(normalizedAddition)) {
        return current;
      }
      const nextContent =
        current.content.length === 0 ? addition : `${current.content}\n${addition}`;
      return yield* set({
        projectId: input.projectId,
        content: nextContent,
        updatedBy: input.updatedBy,
      });
    }
    if (input.action === "patch") {
      const range = yield* findUniqueMatchRange(input.projectId, current.content, input.oldText);
      const replacement = input.content.replace(/\r\n?/g, "\n");
      const nextContent = `${current.content.slice(0, range.start)}${replacement}${current.content.slice(range.end)}`;
      return yield* set({
        projectId: input.projectId,
        content: nextContent,
        updatedBy: input.updatedBy,
      });
    }
    const range = yield* findUniqueMatchRange(input.projectId, current.content, input.oldText);
    const before = current.content.slice(0, range.start).replace(/[ \t]+$/, "");
    const after = current.content.slice(range.end).replace(/^[ \t]+/, "");
    const joined =
      before.endsWith("\n") && after.startsWith("\n")
        ? `${before}${after.slice(1)}`
        : before.length === 0
          ? after.replace(/^\n+/, "")
          : after.length === 0
            ? before.replace(/\n+$/, "")
            : `${before}${after}`;
    return yield* set({
      projectId: input.projectId,
      content: joined.replace(/\n{3,}/g, "\n\n"),
      updatedBy: input.updatedBy,
    });
  });

  return ProjectMemoryService.of({ get, getMany, set, mutate });
});

export const layer = Layer.effect(ProjectMemoryService, make);
