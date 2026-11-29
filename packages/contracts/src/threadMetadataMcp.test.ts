import { assert, describe, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { ProjectId } from "./baseSchemas.ts";
import { THREAD_MANAGED_PROJECTS_MAX } from "./orchestrationV2.ts";
import { ThreadMetadataMcpUpdateInput } from "./threadMetadataMcp.ts";

const decodeUpdate = Schema.decodeUnknownSync(ThreadMetadataMcpUpdateInput);

describe("ThreadMetadataMcpUpdateInput", () => {
  it("rejects malformed client request ids without normalizing valid keys", () => {
    const validKey = "metadata-\ud83d\ude80-1";
    assert.equal(
      decodeUpdate({ action: "regenerate_title", clientRequestId: validKey }).clientRequestId,
      validKey,
    );
    assert.throws(() =>
      decodeUpdate({ action: "regenerate_title", clientRequestId: "metadata-\ud800" }),
    );
    assert.throws(() =>
      decodeUpdate({ action: "regenerate_title", clientRequestId: "metadata-\udc00" }),
    );
  });

  it("validates set_managed_projects action with up to 16 project ids or empty array", () => {
    assert.deepEqual(
      decodeUpdate({ action: "set_managed_projects", managedProjectIds: [] }).managedProjectIds,
      [],
    );
    assert.deepEqual(
      decodeUpdate({ action: "set_managed_projects", managedProjectIds: ["p-1", "p-2"] })
        .managedProjectIds,
      [ProjectId.make("p-1"), ProjectId.make("p-2")],
    );
    assert.throws(() => decodeUpdate({ action: "set_managed_projects" }));
    assert.throws(() =>
      decodeUpdate({ action: "set_managed_projects", title: "Nope", managedProjectIds: [] }),
    );
    assert.throws(() =>
      decodeUpdate({ action: "rename", title: "Valid", managedProjectIds: ["p-1"] }),
    );
    assert.throws(() => decodeUpdate({ action: "regenerate_title", managedProjectIds: ["p-1"] }));
    assert.throws(() =>
      decodeUpdate({
        action: "set_managed_projects",
        managedProjectIds: Array.from(
          { length: THREAD_MANAGED_PROJECTS_MAX + 1 },
          (_, index) => `p-${index}`,
        ),
      }),
    );
  });
});
