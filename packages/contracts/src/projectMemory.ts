import * as Schema from "effect/Schema";
import { IsoDateTime, NonNegativeInt, ProjectId } from "./baseSchemas.ts";

/** Hard character cap per project's curated memory note. */
export const PROJECT_MEMORY_MAX_CHARS = 3_000;

export const ProjectMemoryUpdatedBy = Schema.Literals(["user", "agent"]);
export type ProjectMemoryUpdatedBy = typeof ProjectMemoryUpdatedBy.Type;

export const ProjectMemoryEntry = Schema.Struct({
  projectId: ProjectId,
  content: Schema.String,
  updatedAt: Schema.NullOr(IsoDateTime),
  updatedBy: Schema.NullOr(ProjectMemoryUpdatedBy),
  charCount: NonNegativeInt,
  maxChars: NonNegativeInt,
});
export type ProjectMemoryEntry = typeof ProjectMemoryEntry.Type;

export const ProjectMemoryGetInput = Schema.Struct({
  projectId: ProjectId,
});
export type ProjectMemoryGetInput = typeof ProjectMemoryGetInput.Type;

export const ProjectMemorySetInput = Schema.Struct({
  projectId: ProjectId,
  content: Schema.String,
});
export type ProjectMemorySetInput = typeof ProjectMemorySetInput.Type;

export const ProjectMemoryErrorReason = Schema.Literals([
  "too_long",
  "unsafe_content",
  "match_not_found",
  "match_ambiguous",
  "invalid_request",
  "storage_error",
]);
export type ProjectMemoryErrorReason = typeof ProjectMemoryErrorReason.Type;

export class ProjectMemoryError extends Schema.TaggedError<ProjectMemoryError>()(
  "ProjectMemoryError",
  {
    projectId: Schema.optional(ProjectId),
    reason: ProjectMemoryErrorReason,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}
