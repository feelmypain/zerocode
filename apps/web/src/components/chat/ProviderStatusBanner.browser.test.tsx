import "~/index.css";
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@zerocode/contracts";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

vi.mock(import("../../state/server"), () => ({
  serverEnvironment: {
    refreshProviders: {
      permissionAtom: () => Atom.make(true),
    },
  } as never,
}));

vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: (() => async () => ({ _tag: "Success", value: undefined })) as never,
}));

import { render } from "../../../test/render";
import { ProviderStatusBanner } from "./ProviderStatusBanner";

const environmentId = EnvironmentId.make("env-1");

it("shows unauthenticated title and suppresses advisories for warning-status Antigravity", async () => {
  const status: ServerProvider = {
    instanceId: ProviderInstanceId.make("antigravity"),
    driver: ProviderDriverKind.make("antigravity"),
    enabled: true,
    installed: true,
    version: "1.4.0",
    status: "warning",
    auth: { status: "unauthenticated" },
    checkedAt: "2026-10-01T00:00:00Z",
    models: [],
    skills: [],
    slashCommands: [],
    compatibilityAdvisory: {
      status: "broken",
      message: "Incompatible Antigravity version.",
      recommendedVersion: "2.0.0",
      recommendedRange: null,
    },
  };

  await using screen = await render(
    <ProviderStatusBanner
      environmentId={environmentId}
      status={status}
      onDismiss={() => undefined}
    />,
  );

  await expect
    .element(screen.getByText("Antigravity is unauthenticated", { exact: true }))
    .toBeVisible();
  await expect
    .element(screen.getByText("Open provider setup to sign in with Google.", { exact: true }))
    .toBeVisible();
  await expect
    .element(screen.getByText("Incompatible Antigravity version."))
    .not.toBeInTheDocument();
});
