import type { DiscordRpcSettings as DiscordRpcSettingsValue } from "@zerocode/contracts/discord-rpc";

import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { DiscordRpcAssetsSection } from "./discordRpc/DiscordRpcAssetsSection";
import { DiscordRpcConnectionSection } from "./discordRpc/DiscordRpcConnectionSection";
import { DiscordRpcDisplaySection } from "./discordRpc/DiscordRpcDisplaySection";
import { DiscordRpcPrivacySection } from "./discordRpc/DiscordRpcPrivacySection";
import { DiscordRpcTimestampsSection } from "./discordRpc/DiscordRpcTimestampsSection";
import { SettingsPageContainer } from "./settingsLayout";

export function DiscordRpcSettings() {
  const settings = useClientSettings((current) => current.discordRpc);

  const replaceDiscordRpc = (next: DiscordRpcSettingsValue) => {
    void updateClientSettings({ discordRpc: next });
  };

  const patchDiscordRpc = (patch: Partial<DiscordRpcSettingsValue>) => {
    replaceDiscordRpc({ ...settings, ...patch });
  };

  return (
    <SettingsPageContainer>
      <DiscordRpcConnectionSection
        settings={settings}
        onReplace={replaceDiscordRpc}
        onPatch={patchDiscordRpc}
      />
      <DiscordRpcPrivacySection
        settings={settings}
        onReplace={replaceDiscordRpc}
        onPatch={patchDiscordRpc}
      />
      <DiscordRpcDisplaySection settings={settings} onPatch={patchDiscordRpc} />
      <DiscordRpcTimestampsSection settings={settings} onPatch={patchDiscordRpc} />
      <DiscordRpcAssetsSection settings={settings} onPatch={patchDiscordRpc} />
    </SettingsPageContainer>
  );
}
