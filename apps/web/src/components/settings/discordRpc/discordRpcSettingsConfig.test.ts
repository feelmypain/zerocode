import { DEFAULT_DISCORD_RPC_SETTINGS } from "@zerocode/contracts/discord-rpc";
import { describe, expect, it } from "vite-plus/test";

import {
  addHiddenProjectPatternToSettings,
  appendTemplateToken,
  removeHiddenProjectPatternFromSettings,
  toggleHiddenProjectPatternInSettings,
} from "./discordRpcSettingsConfig";

describe("discordRpcSettingsConfig", () => {
  it("adds, deduplicates case-insensitively, removes, and toggles hidden project patterns", () => {
    const first = addHiddenProjectPatternToSettings(
      { ...DEFAULT_DISCORD_RPC_SETTINGS, hideInPrivateProjects: false },
      "  client-*  ",
    );
    expect(first.added).toBe(true);
    expect(first.clearDraft).toBe(true);
    expect(first.next.hiddenProjectNames).toEqual(["client-*"]);
    expect(first.next.hideInPrivateProjects).toBe(true);

    const duplicate = addHiddenProjectPatternToSettings(first.next, "CLIENT-*");
    expect(duplicate.added).toBe(false);
    expect(duplicate.clearDraft).toBe(true);
    expect(duplicate.next.hiddenProjectNames).toEqual(["client-*"]);

    const toggledOn = toggleHiddenProjectPatternInSettings(first.next, "ZeroCode");
    expect(toggledOn.hiddenProjectNames).toEqual(["client-*", "ZeroCode"]);

    const toggledOff = toggleHiddenProjectPatternInSettings(toggledOn, "zerocode");
    expect(toggledOff.hiddenProjectNames).toEqual(["client-*"]);

    const removed = removeHiddenProjectPatternFromSettings(toggledOff, "client-*");
    expect(removed.hiddenProjectNames).toEqual([]);
  });

  it("appends template tokens with clean spacing and respects Discord max text length", () => {
    expect(appendTemplateToken("", "{project}")).toBe("{project}");
    expect(appendTemplateToken("Working on ", "{project}")).toBe("Working on {project}");
    expect(appendTemplateToken("Shipping", "{project}")).toBe("Shipping {project}");
    expect(appendTemplateToken("x".repeat(125), "{project}")).toBeNull();
  });
});
