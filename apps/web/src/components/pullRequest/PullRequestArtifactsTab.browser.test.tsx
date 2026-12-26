import { EnvironmentId, ProjectId } from "@zerocode/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { createRef } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import PullRequestArtifactsTab from "./PullRequestArtifactsTab";

vi.mock(import("~/browser/useOpenLink"), () => ({ useOpenLink: () => vi.fn() }) as never);

vi.mock(import("~/state/pullRequests"), async (original) => {
  const actual = await original();
  const reports = Atom.make(
    AsyncResult.success({
      items: [
        { number: 7, name: "Visual diff", markdown: null, htmlUpdatedAt: "2026-12-15T00:00:00Z" },
      ],
      hasNextPage: false,
    }),
  );
  const source = Atom.make(
    AsyncResult.success({
      items: [],
      hasNextPage: false,
      html: `<script>fetch("data:,chart").catch(() => parent.parent.postMessage("chart ready", "*"))</script>`,
    }),
  );
  return {
    ...actual,
    pullRequestEnvironment: {
      ...actual.pullRequestEnvironment,
      artifacts: (({ input }: { input: { html?: { number: number } } }) =>
        input.html?.number === 7 ? source : reports) as never,
    },
  };
});

it("requires a preview click to run an HTML report in an isolated frame with connections blocked", async () => {
  await using screen = await render(
    <PullRequestArtifactsTab
      active
      refreshRef={createRef()}
      environmentId={EnvironmentId.make("environment")}
      reference={{ projectId: ProjectId.make("project"), repository: "acme/web", number: 7 }}
      headSha={"a".repeat(40)}
      cwd="/w"
      host={{
        url: "https://github.com/acme/web/pull/7/artifacts",
        openLabel: "Open on GitHub",
        threadRef: null,
      }}
    />,
  );
  await userEvent.click(screen.getByRole("button", { name: "Visual diff" }));
  await expect.element(screen.getByText(/<script>fetch/)).toBeVisible();
  await expect.element(screen.getByRole("link", { name: "Open on GitHub" })).toBeVisible();
  expect(screen.container.querySelector("iframe")).toBeNull();
  const ready = Promise.withResolvers<string>();
  const receive = (event: MessageEvent) => {
    if (event.data === "chart ready") ready.resolve(event.origin);
  };
  window.addEventListener("message", receive);
  try {
    await userEvent.click(screen.getByRole("button", { name: "Preview", exact: true }));
    expect(await ready.promise).toBe("null");
    await userEvent.click(screen.getByRole("button", { name: "Source", exact: true }));
    expect(screen.container.querySelector("iframe")).toBeNull();
  } finally {
    window.removeEventListener("message", receive);
  }
});
