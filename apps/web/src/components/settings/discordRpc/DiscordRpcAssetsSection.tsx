import {
  MAX_DISCORD_RPC_BUTTON_LABEL_LENGTH,
  MAX_DISCORD_RPC_TEXT_LENGTH,
  MAX_DISCORD_RPC_URL_LENGTH,
  type DiscordRpcSettings,
} from "@zerocode/contracts/discord-rpc";
import {
  isValidDiscordRpcHttpsUrl,
  isValidDiscordRpcImageValue,
} from "@zerocode/shared/discordRpc";
import { T, useGT } from "gt-react";
import type { ReactNode } from "react";

import { Input } from "../../ui/input";
import { Switch } from "../../ui/switch";
import { SettingsRow, SettingsSection } from "../settingsLayout";
import { useSearchableSetting } from "../settingsSearch";

function ImageAssetFields({
  keyAriaLabel,
  keyPlaceholder,
  keyValue,
  keyInvalid,
  onKeyChange,
  tooltipAriaLabel,
  tooltipPlaceholder,
  tooltipValue,
  onTooltipChange,
}: {
  readonly keyAriaLabel: string;
  readonly keyPlaceholder: string;
  readonly keyValue: string;
  readonly keyInvalid: boolean;
  readonly onKeyChange: (next: string) => void;
  readonly tooltipAriaLabel: string;
  readonly tooltipPlaceholder: string;
  readonly tooltipValue: string;
  readonly onTooltipChange: (next: string) => void;
}) {
  return (
    <div className="mt-3 mb-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
      <div className="space-y-1">
        <Input
          size="sm"
          maxLength={MAX_DISCORD_RPC_URL_LENGTH}
          aria-label={keyAriaLabel}
          aria-invalid={keyInvalid || undefined}
          placeholder={keyPlaceholder}
          value={keyValue}
          onChange={(event) => onKeyChange(event.target.value.slice(0, MAX_DISCORD_RPC_URL_LENGTH))}
        />
        {keyInvalid ? (
          <p className="text-xs text-destructive-foreground">
            <T>Use a valid Discord asset key or an https:// image URL.</T>
          </p>
        ) : null}
      </div>
      <Input
        size="sm"
        maxLength={MAX_DISCORD_RPC_TEXT_LENGTH}
        aria-label={tooltipAriaLabel}
        placeholder={tooltipPlaceholder}
        value={tooltipValue}
        onChange={(event) =>
          onTooltipChange(event.target.value.slice(0, MAX_DISCORD_RPC_TEXT_LENGTH))
        }
      />
    </div>
  );
}

function ProfileButtonRow({
  heading,
  labelAriaLabel,
  labelPlaceholder,
  labelValue,
  onLabelChange,
  urlAriaLabel,
  urlValue,
  urlInvalid,
  urlErrorMessage,
  onUrlChange,
}: {
  readonly heading: ReactNode;
  readonly labelAriaLabel: string;
  readonly labelPlaceholder: string;
  readonly labelValue: string;
  readonly onLabelChange: (next: string) => void;
  readonly urlAriaLabel: string;
  readonly urlValue: string;
  readonly urlInvalid: boolean;
  readonly urlErrorMessage: ReactNode;
  readonly onUrlChange: (next: string) => void;
}) {
  return (
    <div className="space-y-1">
      <p className="text-xs font-medium text-muted-foreground">{heading}</p>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)]">
        <Input
          size="sm"
          maxLength={MAX_DISCORD_RPC_BUTTON_LABEL_LENGTH}
          aria-label={labelAriaLabel}
          placeholder={labelPlaceholder}
          value={labelValue}
          onChange={(event) =>
            onLabelChange(event.target.value.slice(0, MAX_DISCORD_RPC_BUTTON_LABEL_LENGTH))
          }
        />
        <Input
          size="sm"
          maxLength={MAX_DISCORD_RPC_URL_LENGTH}
          aria-label={urlAriaLabel}
          aria-invalid={urlInvalid || undefined}
          placeholder="https://example.com"
          value={urlValue}
          onChange={(event) => onUrlChange(event.target.value.slice(0, MAX_DISCORD_RPC_URL_LENGTH))}
        />
      </div>
      {urlInvalid ? (
        <p className="text-xs text-destructive-foreground" role="alert">
          {urlErrorMessage}
        </p>
      ) : null}
    </div>
  );
}

export function DiscordRpcAssetsSection({
  settings,
  onPatch,
}: {
  readonly settings: DiscordRpcSettings;
  readonly onPatch: (patch: Partial<DiscordRpcSettings>) => void;
}) {
  const gt = useGT();
  const setting = useSearchableSetting();

  const largeImageInvalid = !isValidDiscordRpcImageValue(settings.largeImageKey);
  const smallImageInvalid = !isValidDiscordRpcImageValue(settings.smallImageKey);
  const button1UrlInvalid =
    settings.button1Url.trim().length > 0 && !isValidDiscordRpcHttpsUrl(settings.button1Url);
  const button2UrlInvalid =
    settings.button2Url.trim().length > 0 && !isValidDiscordRpcHttpsUrl(settings.button2Url);

  return (
    <SettingsSection id="discord-rpc-assets" title={gt("Assets & profile buttons")}>
      <SettingsRow
        {...setting("discord-rpc-large-image")}
        description={gt(
          "Optional Discord Developer Portal asset key or HTTPS image URL and hover tooltip.",
        )}
      >
        <ImageAssetFields
          keyAriaLabel={gt("Large image key or URL")}
          keyPlaceholder={gt("Large image key or https:// URL")}
          keyValue={settings.largeImageKey}
          keyInvalid={largeImageInvalid}
          onKeyChange={(largeImageKey) => onPatch({ largeImageKey })}
          tooltipAriaLabel={gt("Large image tooltip")}
          tooltipPlaceholder={gt("Large image tooltip")}
          tooltipValue={settings.largeImageText}
          onTooltipChange={(largeImageText) => onPatch({ largeImageText })}
        />
      </SettingsRow>

      <SettingsRow
        {...setting("discord-rpc-small-image")}
        description={gt("Display a small overlay badge in the corner of the main activity image.")}
        control={
          <Switch
            checked={settings.showSmallImage}
            aria-label={gt("Show small badge image")}
            onCheckedChange={(checked) => onPatch({ showSmallImage: checked })}
          />
        }
      >
        {settings.showSmallImage ? (
          <ImageAssetFields
            keyAriaLabel={gt("Small image key or URL")}
            keyPlaceholder={gt("Small image key or https:// URL")}
            keyValue={settings.smallImageKey}
            keyInvalid={smallImageInvalid}
            onKeyChange={(smallImageKey) => onPatch({ smallImageKey })}
            tooltipAriaLabel={gt("Small image tooltip")}
            tooltipPlaceholder={gt("Tooltip (defaults to provider & model)")}
            tooltipValue={settings.smallImageText}
            onTooltipChange={(smallImageText) => onPatch({ smallImageText })}
          />
        ) : null}
      </SettingsRow>

      <SettingsRow
        {...setting("discord-rpc-buttons")}
        description={gt("Add up to two clickable HTTPS links to your Discord Rich Presence card.")}
        control={
          <Switch
            checked={settings.showButtons}
            aria-label={gt("Show profile buttons")}
            onCheckedChange={(checked) => onPatch({ showButtons: checked })}
          />
        }
      >
        {settings.showButtons ? (
          <div className="mt-3 mb-2 space-y-3">
            <ProfileButtonRow
              heading={<T>Button 1</T>}
              labelAriaLabel={gt("Button 1 label")}
              labelPlaceholder={gt("Label")}
              labelValue={settings.button1Label}
              onLabelChange={(button1Label) => onPatch({ button1Label })}
              urlAriaLabel={gt("Button 1 URL")}
              urlValue={settings.button1Url}
              urlInvalid={button1UrlInvalid}
              urlErrorMessage={<T>Button 1 URL must be a valid https:// address.</T>}
              onUrlChange={(button1Url) => onPatch({ button1Url })}
            />

            <ProfileButtonRow
              heading={<T>Button 2</T>}
              labelAriaLabel={gt("Button 2 label")}
              labelPlaceholder={gt("Label (optional)")}
              labelValue={settings.button2Label}
              onLabelChange={(button2Label) => onPatch({ button2Label })}
              urlAriaLabel={gt("Button 2 URL")}
              urlValue={settings.button2Url}
              urlInvalid={button2UrlInvalid}
              urlErrorMessage={<T>Button 2 URL must be a valid https:// address.</T>}
              onUrlChange={(button2Url) => onPatch({ button2Url })}
            />
          </div>
        ) : null}
      </SettingsRow>
    </SettingsSection>
  );
}
