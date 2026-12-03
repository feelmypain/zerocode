import {
  DISCORD_RPC_TIMESTAMP_MODES,
  type DiscordRpcSettings,
} from "@zerocode/contracts/discord-rpc";
import { msg, useGT, useMessages } from "gt-react";

import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { SettingsRow, SettingsSection } from "../settingsLayout";
import { useSearchableSetting } from "../settingsSearch";
import {
  IDLE_TIMEOUT_OPTIONS,
  TIMESTAMP_MODE_LABELS,
  isDiscordRpcTimestampMode,
} from "./discordRpcSettingsConfig";

export function DiscordRpcTimestampsSection({
  settings,
  onPatch,
}: {
  readonly settings: DiscordRpcSettings;
  readonly onPatch: (patch: Partial<DiscordRpcSettings>) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();

  const idleTimeoutLabel =
    IDLE_TIMEOUT_OPTIONS.find((option) => option.value === settings.idleTimeoutMinutes)?.label ??
    msg("{minutes} minutes", { minutes: settings.idleTimeoutMinutes });

  return (
    <SettingsSection id="discord-rpc-timestamps" title={gt("Timestamps & idle")}>
      <SettingsRow
        {...setting("discord-rpc-timestamp-mode")}
        description={gt("Choose which elapsed timer is displayed alongside your activity.")}
        control={
          <div className="w-full sm:w-52">
            <Select
              value={settings.timestampMode}
              onValueChange={(value) => {
                if (isDiscordRpcTimestampMode(value)) {
                  onPatch({ timestampMode: value });
                }
              }}
            >
              <SelectTrigger size="sm" className="w-full min-w-0" aria-label={gt("Elapsed time")}>
                <SelectValue>{m(TIMESTAMP_MODE_LABELS[settings.timestampMode])}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                {DISCORD_RPC_TIMESTAMP_MODES.map((mode) => (
                  <SelectItem key={mode} value={mode}>
                    {m(TIMESTAMP_MODE_LABELS[mode])}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
        }
      />

      <SettingsRow
        {...setting("discord-rpc-idle-timeout")}
        description={gt(
          "Switch to idle status after this period of keyboard and pointer inactivity.",
        )}
        control={
          <div className="w-full sm:w-44">
            <Select
              value={String(settings.idleTimeoutMinutes)}
              onValueChange={(value) => {
                if (value === null) return;
                const parsed = Number.parseInt(value, 10);
                if (Number.isFinite(parsed) && parsed >= 0) {
                  onPatch({ idleTimeoutMinutes: parsed });
                }
              }}
            >
              <SelectTrigger size="sm" className="w-full min-w-0" aria-label={gt("Idle timeout")}>
                <SelectValue>{m(idleTimeoutLabel)}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                {IDLE_TIMEOUT_OPTIONS.map((option) => (
                  <SelectItem key={option.value} value={String(option.value)}>
                    {m(option.label)}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
        }
      />
    </SettingsSection>
  );
}
