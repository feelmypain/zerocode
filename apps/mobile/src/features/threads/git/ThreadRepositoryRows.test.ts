import { ProjectId, TrimmedNonEmptyString } from "@zerocode/contracts";
import { describe, expect, it } from "vite-plus/test";

import { managedProjectRepositorySections } from "./managedProjectRepositories";

describe("managedProjectRepositorySections", () => {
  it("lists managed project repos distinct from threadCwd and existing sections", () => {
    const sections = managedProjectRepositorySections({
      managedProjects: [
        {
          id: ProjectId.make("same-as-primary"),
          title: TrimmedNonEmptyString.make("Primary"),
          workspaceRoot: TrimmedNonEmptyString.make("/repos/primary/"),
          repositoryIdentity: null,
        },
        {
          id: ProjectId.make("already-changed"),
          title: TrimmedNonEmptyString.make("Already Changed"),
          workspaceRoot: TrimmedNonEmptyString.make("/repos/changed"),
          repositoryIdentity: null,
        },
        {
          id: ProjectId.make("api"),
          title: TrimmedNonEmptyString.make("API"),
          workspaceRoot: TrimmedNonEmptyString.make("/repos/api"),
        },
        {
          id: ProjectId.make("umbrella"),
          title: TrimmedNonEmptyString.make("Umbrella"),
          workspaceRoot: TrimmedNonEmptyString.make("/repos/umbrella"),
          repositoryIdentity: null,
          trackedFolders: [
            {
              name: TrimmedNonEmptyString.make("svc-a"),
              path: TrimmedNonEmptyString.make("/repos/umbrella/svc-a"),
            },
            {
              name: TrimmedNonEmptyString.make("api-dup"),
              path: TrimmedNonEmptyString.make("/repos/api"),
            },
          ],
        },
      ],
      threadCwd: "/repos/primary",
      existingSections: [{ key: "/repos/changed", cwd: "/repos/changed" }],
    });

    expect(sections).toEqual([
      { key: "/repos/api", name: "API", cwd: "/repos/api", origin: "changed" },
      {
        key: "/repos/umbrella/svc-a",
        name: "svc-a",
        cwd: "/repos/umbrella/svc-a",
        origin: "changed",
      },
    ]);
  });
});
