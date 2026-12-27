import {
  DEFAULT_DISCORD_RPC_SETTINGS,
  DISCORD_RPC_ACTIVITY_TYPES,
  isValidDiscordRpcClientId,
  resolveEffectiveDiscordRpcClientId,
  type DiscordRpcSettings,
} from "@zerocode/contracts/discord-rpc";
import * as Equal from "effect/Equal";
import { T, useGT, useMessages } from "gt-react";
import { ExternalLinkIcon } from "lucide-react";

import { ensureLocalApi } from "../../../localApi";
import { isDiscordRpcSetByDesktopApp } from "../../../state/discordRpc";
import { usePrimaryEnvironment } from "../../../state/environments";
import { InlineButton } from "../../ui/button";
import { Input } from "../../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { Switch } from "../../ui/switch";
import { SettingResetButton, SettingsRow, SettingsSection } from "../settingsLayout";
import { useSearchableSetting } from "../settingsSearch";
import { DiscordRpcPreviewCard } from "./DiscordRpcPreviewCard";
import {
  ACTIVITY_TYPE_LABELS,
  DISCORD_DEVELOPER_PORTAL_URL,
  isDiscordRpcActivityType,
} from "./discordRpcSettingsConfig";

export function DiscordRpcConnectionSection({
  settings,
  onReplace,
  onPatch,
}: {
  readonly settings: DiscordRpcSettings;
  readonly onReplace: (next: DiscordRpcSettings) => void;
  readonly onPatch: (patch: Partial<DiscordRpcSettings>) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const setByDesktopApp = isDiscordRpcSetByDesktopApp(usePrimaryEnvironment());

  const isDirty = !Equal.equals(settings, DEFAULT_DISCORD_RPC_SETTINGS);
  const effectiveClientId = resolveEffectiveDiscordRpcClientId(settings.clientId);
  const hasBuiltInClientId = resolveEffectiveDiscordRpcClientId("").length > 0;
  const hasCustomClientId = settings.clientId.trim().length > 0;
  const clientIdInvalid = !isValidDiscordRpcClientId(settings.clientId);

  return (
    <SettingsSection
      id="discord-rpc"
      title={gt("Discord Rich Presence")}
      titleAction={
        isDirty ? (
          <SettingResetButton
            ariaLabel={gt("Reset Discord Rich Presence settings to default")}
            onClick={() => onReplace(DEFAULT_DISCORD_RPC_SETTINGS)}
          />
        ) : null
      }
    >
      <div className="p-3 sm:p-4">
        <DiscordRpcPreviewCard settings={settings} />
      </div>

      <SettingsRow
        {...setting("discord-rpc-enabled")}
        description={gt("Share your current ZeroCode workspace activity on your Discord profile.")}
        control={
          <Switch
            checked={settings.enabled && !setByDesktopApp}
            disabled={setByDesktopApp}
            aria-label={gt("Enable Discord Rich Presence")}
            onCheckedChange={(checked) => onPatch({ enabled: checked })}
          />
        }
      />

      <SettingsRow
        {...setting("discord-rpc-client-id")}
        description={gt(
          "Leave blank to use ZeroCode's built-in Discord app, or enter a custom Application ID to override it.",
        )}
        status={
          clientIdInvalid ? (
            <span className="text-destructive-foreground">
              <T>
                Enter a valid 17–20 digit Discord Application ID, or leave blank to use ZeroCode's
                built-in app.
              </T>
            </span>
          ) : hasCustomClientId ? (
            <span className="inline-flex flex-wrap items-center gap-1.5">
              <T>Using custom Discord Application ID.</T>
              {hasBuiltInClientId ? (
                <InlineButton onClick={() => onPatch({ clientId: "" })}>
                  <T>Use built-in app</T>
                </InlineButton>
              ) : null}
            </span>
          ) : effectiveClientId.length > 0 ? (
            <span className="inline-flex flex-wrap items-center gap-1.5">
              <T>Using ZeroCode's built-in Discord app. No setup required.</T>
              <InlineButton
                onClick={() =>
                  void ensureLocalApi().shell.openExternal(DISCORD_DEVELOPER_PORTAL_URL)
                }
              >
                <T>Open Developer Portal</T>
                <ExternalLinkIcon className="size-3" />
              </InlineButton>
            </span>
          ) : (
            <span className="inline-flex flex-wrap items-center gap-1.5">
              <T>Create an app in the Discord Developer Portal and paste its Application ID.</T>
              <InlineButton
                onClick={() =>
                  void ensureLocalApi().shell.openExternal(DISCORD_DEVELOPER_PORTAL_URL)
                }
              >
                <T>Open Developer Portal</T>
                <ExternalLinkIcon className="size-3" />
              </InlineButton>
            </span>
          )
        }
        control={
          <div className="w-full sm:w-56">
            <Input
              size="sm"
              font="mono"
              maxLength={32}
              aria-label={gt("Discord Application ID")}
              aria-invalid={clientIdInvalid || undefined}
              placeholder={hasBuiltInClientId ? gt("Built-in ZeroCode app") : "1234567890123456789"}
              value={settings.clientId}
              onChange={(event) => onPatch({ clientId: event.target.value.slice(0, 32) })}
            />
          </div>
        }
      />

      <SettingsRow
        {...setting("discord-rpc-activity-type")}
        description={gt("Choose the activity verb shown above ZeroCode on Discord.")}
        control={
          <div className="w-full sm:w-44">
            <Select
              value={settings.activityType}
              onValueChange={(value) => {
                if (isDiscordRpcActivityType(value)) {
                  onPatch({ activityType: value });
                }
              }}
            >
              <SelectTrigger size="sm" className="w-full min-w-0" aria-label={gt("Activity type")}>
                <SelectValue>{m(ACTIVITY_TYPE_LABELS[settings.activityType])}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                {DISCORD_RPC_ACTIVITY_TYPES.map((type) => (
                  <SelectItem key={type} value={type}>
                    {m(ACTIVITY_TYPE_LABELS[type])}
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
