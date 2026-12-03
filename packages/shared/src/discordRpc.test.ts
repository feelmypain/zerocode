import {
  DEFAULT_DISCORD_RPC_SETTINGS,
  DEFAULT_DISCORD_RPC_STATUS,
  isValidDiscordRpcClientId,
  resolveEffectiveDiscordRpcClientId,
  type DiscordRpcPresenceContext,
} from "@zerocode/contracts/discord-rpc";
import { describe, expect, it } from "vite-plus/test";

import {
  applyDiscordRpcPrivacyPreset,
  areDiscordRpcActivitiesEqual,
  areDiscordRpcStatusesEqual,
  buildDiscordRpcActivity,
  formatDiscordRpcTemplate,
  inferDiscordRpcPrivacyPreset,
  isProjectHiddenByDiscordPrivacy,
  isValidDiscordRpcHttpsUrl,
  isValidDiscordRpcImageValue,
  sanitizeDiscordRpcText,
  withDiscordRpcPrivacyFlag,
} from "./discordRpc.ts";

const SAMPLE_CONTEXT: DiscordRpcPresenceContext = {
  projectName: "acme-billing",
  threadTitle: "Fix Stripe webhook retry race",
  branch: "fix/stripe-42",
  providerName: "Claude",
  modelName: "claude-sonnet-4",
  agentStatus: "working",
  isSuperProject: false,
  superProjectCount: 1,
  isEphemeralThread: false,
  isWindowFocused: true,
  isUserIdle: false,
  sessionStartedAtMs: 1_700_000_000_000,
  threadStartedAtMs: 1_700_000_600_000,
  turnStartedAtMs: 1_700_000_900_000,
};

describe("discordRpc privacy and activity formatting", () => {
  it("returns invisible null activity when disabled", () => {
    const result = buildDiscordRpcActivity(
      { ...DEFAULT_DISCORD_RPC_SETTINGS, enabled: false },
      SAMPLE_CONTEXT,
    );
    expect(result.visible).toBe(false);
    expect(result.activity).toBeNull();
    expect(result.visibleFields).toEqual([]);
    expect(result.redactedFields).toEqual([]);
  });

  it("enables stealth privacy preset by default and computes balanced preset audit fields", () => {
    expect(DEFAULT_DISCORD_RPC_SETTINGS.enabled).toBe(true);
    expect(DEFAULT_DISCORD_RPC_SETTINGS.privacyPreset).toBe("stealth");
    expect(inferDiscordRpcPrivacyPreset(DEFAULT_DISCORD_RPC_SETTINGS)).toBe("stealth");

    const stealthResult = buildDiscordRpcActivity(DEFAULT_DISCORD_RPC_SETTINGS, SAMPLE_CONTEXT);
    expect(stealthResult.visible).toBe(true);
    expect(stealthResult.activity?.type).toBe(0);
    expect(stealthResult.activity?.details).toBe("Coding with AI agents");
    expect(stealthResult.activity?.state).toBe("Using ZeroCode");
    expect(stealthResult.activity?.startTimestampSec).toBe(1_700_000_000);
    expect(stealthResult.visibleFields).toEqual(["timestamp"]);
    expect(stealthResult.redactedFields).toEqual([
      "project",
      "thread",
      "branch",
      "provider",
      "model",
      "status",
    ]);

    const balanced = applyDiscordRpcPrivacyPreset(DEFAULT_DISCORD_RPC_SETTINGS, "balanced");
    const result = buildDiscordRpcActivity(balanced, SAMPLE_CONTEXT);
    expect(result.visible).toBe(true);
    expect(result.activity?.type).toBe(0);
    expect(result.activity?.details).toBe("Working on acme-billing");
    expect(result.activity?.state).toBe("Agent working · Claude (claude-sonnet-4)");
    expect(result.activity?.startTimestampSec).toBe(1_700_000_000);
    expect(result.visibleFields).toEqual(["project", "provider", "model", "status", "timestamp"]);
    expect(result.redactedFields).toEqual(["thread", "branch"]);
  });

  it("supports full and stealth privacy presets and infers custom when toggling a single flag", () => {
    const full = applyDiscordRpcPrivacyPreset(
      { ...DEFAULT_DISCORD_RPC_SETTINGS, enabled: true },
      "full",
    );
    expect(full.privacyPreset).toBe("full");
    const fullResult = buildDiscordRpcActivity(full, SAMPLE_CONTEXT);
    expect(fullResult.activity?.details).toBe(
      "Working on acme-billing · on fix/stripe-42 · Fix Stripe webhook retry race",
    );
    expect(fullResult.redactedFields).toEqual([]);
    expect(fullResult.visibleFields).toEqual([
      "project",
      "thread",
      "branch",
      "provider",
      "model",
      "status",
      "timestamp",
    ]);

    const stealth = applyDiscordRpcPrivacyPreset(full, "stealth");
    expect(stealth.privacyPreset).toBe("stealth");
    const stealthResult = buildDiscordRpcActivity(stealth, SAMPLE_CONTEXT);
    expect(stealthResult.activity?.details).toBe("Coding with AI agents");
    expect(stealthResult.activity?.state).toBe("Using ZeroCode");
    expect(stealthResult.visibleFields).toEqual(["timestamp"]);
    expect(stealthResult.redactedFields).toContain("project");
    expect(stealthResult.redactedFields).toContain("provider");
    expect(stealthResult.redactedFields).toContain("model");

    const custom = withDiscordRpcPrivacyFlag(stealth, "showProviderName", true);
    expect(custom.privacyPreset).toBe("custom");
    expect(inferDiscordRpcPrivacyPreset(custom)).toBe("custom");
  });

  it("masks private projects matched by exact name or wildcard glob", () => {
    const patterns = ["client-*", "*secret*", "internal"];
    expect(isProjectHiddenByDiscordPrivacy("Client-Payroll", patterns)).toBe(true);
    expect(isProjectHiddenByDiscordPrivacy("my-secret-repo", patterns)).toBe(true);
    expect(isProjectHiddenByDiscordPrivacy("INTERNAL", patterns)).toBe(true);
    expect(isProjectHiddenByDiscordPrivacy("ZeroCode", patterns)).toBe(false);

    const settings = applyDiscordRpcPrivacyPreset(
      {
        ...DEFAULT_DISCORD_RPC_SETTINGS,
        enabled: true,
        hiddenProjectNames: ["acme-*"],
        hiddenProjectPlaceholder: "Confidential repo",
      },
      "full",
    );
    const result = buildDiscordRpcActivity(settings, SAMPLE_CONTEXT);
    expect(result.maskedByPrivateProject).toBe(true);
    expect(result.activity?.details).toBe("Working on Confidential repo");
    expect(result.activity?.details).not.toContain("acme-billing");
    expect(result.activity?.details).not.toContain("stripe-42");
    expect(result.activity?.details).not.toContain("Stripe");
    expect(result.visibleFields).not.toContain("project");
    expect(result.redactedFields).toContain("project");
    expect(result.redactedFields).toContain("thread");
    expect(result.redactedFields).toContain("branch");
  });

  it("masks ephemeral threads when hideInEphemeralThreads is enabled", () => {
    const settings = applyDiscordRpcPrivacyPreset(
      { ...DEFAULT_DISCORD_RPC_SETTINGS, enabled: true },
      "full",
    );
    const result = buildDiscordRpcActivity(settings, {
      ...SAMPLE_CONTEXT,
      isEphemeralThread: true,
    });
    expect(result.maskedByEphemeral).toBe(true);
    expect(result.activity?.details).toBe("Working on Private project");
    expect(result.activity?.details).not.toContain("acme-billing");
    expect(result.visibleFields).not.toContain("project");
  });

  it("hides presence when idle if hideWhenIdle is enabled, otherwise renders idleText", () => {
    const idleContext: DiscordRpcPresenceContext = {
      ...SAMPLE_CONTEXT,
      agentStatus: "idle",
      isUserIdle: true,
    };

    const hiddenResult = buildDiscordRpcActivity(
      { ...DEFAULT_DISCORD_RPC_SETTINGS, enabled: true, hideWhenIdle: true },
      idleContext,
    );
    expect(hiddenResult.visible).toBe(false);
    expect(hiddenResult.hiddenByIdle).toBe(true);

    const shownResult = buildDiscordRpcActivity(
      {
        ...applyDiscordRpcPrivacyPreset(DEFAULT_DISCORD_RPC_SETTINGS, "balanced"),
        enabled: true,
        hideWhenIdle: false,
        idleText: "Stepped away",
      },
      idleContext,
    );
    expect(shownResult.visible).toBe(true);
    expect(shownResult.activity?.details).toBe("Stepped away");
    expect(shownResult.activity?.state).toBe("acme-billing");
  });

  it("supports custom templates and collapses redacted tokens cleanly", () => {
    expect(
      formatDiscordRpcTemplate("{project} · {branch} ({model})", {
        project: "ZeroCode",
        branch: "",
        model: "",
      }),
    ).toBe("ZeroCode");

    const settings = {
      ...applyDiscordRpcPrivacyPreset(DEFAULT_DISCORD_RPC_SETTINGS, "balanced"),
      enabled: true,
      showGitBranch: false,
      showModelName: false,
      detailsMode: "custom" as const,
      customDetailsTemplate: "Editing {project} · {branch}",
      stateMode: "custom" as const,
      customStateTemplate: "{status} · {provider} ({model})",
    };
    const result = buildDiscordRpcActivity(settings, SAMPLE_CONTEXT);
    expect(result.activity?.details).toBe("Editing acme-billing");
    expect(result.activity?.state).toBe("Agent working · Claude");
  });

  it("respects timestamp modes, Super Project repo counts, activity types, and HTTPS-only buttons", () => {
    const result = buildDiscordRpcActivity(
      {
        ...applyDiscordRpcPrivacyPreset(DEFAULT_DISCORD_RPC_SETTINGS, "balanced"),
        enabled: true,
        activityType: "watching",
        timestampMode: "turn",
        showButtons: true,
        button1Label: "ZeroCode",
        button1Url: "https://github.com/feelmypain/zerocode",
        button2Label: "Bad Link",
        button2Url: "javascript:alert(1)",
      },
      {
        ...SAMPLE_CONTEXT,
        isSuperProject: true,
        superProjectCount: 5,
      },
    );

    expect(result.activity?.type).toBe(3);
    expect(result.activity?.details).toBe("acme-billing · Super Project (5 repos)");
    expect(result.activity?.startTimestampSec).toBe(1_700_000_900);
    expect(result.visibleFields).toContain("superProjectCount");
    expect(result.visibleFields).toContain("timestamp");
    expect(result.activity?.buttons).toEqual([
      { label: "ZeroCode", url: "https://github.com/feelmypain/zerocode" },
    ]);

    const noTimestamp = buildDiscordRpcActivity(
      { ...DEFAULT_DISCORD_RPC_SETTINGS, enabled: true, timestampMode: "off" },
      SAMPLE_CONTEXT,
    );
    expect(noTimestamp.redactedFields).toContain("timestamp");
    expect(noTimestamp.visibleFields).not.toContain("timestamp");

    expect(isValidDiscordRpcHttpsUrl("https://example.com")).toBe(true);
    expect(isValidDiscordRpcHttpsUrl("http://example.com")).toBe(false);
    expect(isValidDiscordRpcImageValue("zerocode_logo")).toBe(true);
    expect(isValidDiscordRpcImageValue("https://example.com/icon.png")).toBe(true);
    expect(isValidDiscordRpcImageValue("javascript:foo")).toBe(false);
    expect(sanitizeDiscordRpcText("x")).toBe("x ");
    expect(sanitizeDiscordRpcText("a".repeat(140), 128)?.length).toBe(128);
  });

  it("supports composable activity enrichers and structural equality comparisons", () => {
    const settings = {
      ...applyDiscordRpcPrivacyPreset(DEFAULT_DISCORD_RPC_SETTINGS, "balanced"),
      enabled: true,
    };
    const enriched = buildDiscordRpcActivity(settings, SAMPLE_CONTEXT, {
      enrichers: [
        (activity, meta) => ({
          ...activity,
          largeImageText: `${activity.largeImageText ?? "ZeroCode"} (${meta.variables.provider})`,
        }),
      ],
    });
    expect(enriched.activity?.largeImageText).toBe("ZeroCode (Claude)");

    const base = buildDiscordRpcActivity(settings, SAMPLE_CONTEXT);
    expect(areDiscordRpcActivitiesEqual(base.activity, { ...base.activity! })).toBe(true);
    expect(areDiscordRpcActivitiesEqual(base.activity, enriched.activity)).toBe(false);
    expect(areDiscordRpcActivitiesEqual(null, null)).toBe(true);
    expect(areDiscordRpcActivitiesEqual(base.activity, null)).toBe(false);

    const statusA = {
      ...DEFAULT_DISCORD_RPC_STATUS,
      connectionState: "connected" as const,
      activeActivity: base.activity,
    };
    expect(
      areDiscordRpcStatusesEqual(statusA, { ...statusA, activeActivity: { ...base.activity! } }),
    ).toBe(true);
    expect(
      areDiscordRpcStatusesEqual(statusA, { ...statusA, activeActivity: enriched.activity }),
    ).toBe(false);
  });

  it("uses the built-in ZeroCode Discord Application ID by default and supports custom overrides", () => {
    expect(DEFAULT_DISCORD_RPC_SETTINGS.clientId).toBe("");
    expect(resolveEffectiveDiscordRpcClientId("")).toBe("1578109025998868490");
    expect(resolveEffectiveDiscordRpcClientId("   ")).toBe("1578109025998868490");
    expect(resolveEffectiveDiscordRpcClientId("987654321098765432")).toBe("987654321098765432");
    expect(resolveEffectiveDiscordRpcClientId("invalid-id")).toBe("");
    expect(isValidDiscordRpcClientId("")).toBe(true);
    expect(isValidDiscordRpcClientId("987654321098765432")).toBe(true);
    expect(isValidDiscordRpcClientId("invalid-id")).toBe(false);
  });
});
