import {
  DISCORD_RPC_TEXT_MODES,
  MAX_DISCORD_RPC_TEXT_LENGTH,
  type DiscordRpcSettings,
  type DiscordRpcTextMode,
} from "@zerocode/contracts/discord-rpc";
import { DISCORD_RPC_TEMPLATE_VARIABLES } from "@zerocode/shared/discordRpc";
import { T, useGT, useMessages } from "gt-react";

import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { SettingsRow, SettingsSection } from "../settingsLayout";
import { useSearchableSetting } from "../settingsSearch";
import {
  TEXT_MODE_LABELS,
  appendTemplateToken,
  isDiscordRpcTextMode,
} from "./discordRpcSettingsConfig";

function TemplateVariableChips({ onInsert }: { readonly onInsert: (variable: string) => void }) {
  const gt = useGT();
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <span className="text-xs text-muted-foreground">
        <T>Variables:</T>
      </span>
      {DISCORD_RPC_TEMPLATE_VARIABLES.map((token) => (
        <Button
          key={token}
          size="micro"
          variant="outline"
          aria-label={gt("Insert {token}", { token })}
          onClick={() => onInsert(token)}
        >
          <span className="font-mono">{token}</span>
        </Button>
      ))}
    </div>
  );
}

function TemplateModeRow({
  settingId,
  description,
  selectAriaLabel,
  mode,
  onModeChange,
  templateAriaLabel,
  templatePlaceholder,
  templateValue,
  onTemplateChange,
}: {
  readonly settingId: "discord-rpc-details-mode" | "discord-rpc-state-mode";
  readonly description: string;
  readonly selectAriaLabel: string;
  readonly mode: DiscordRpcTextMode;
  readonly onModeChange: (mode: DiscordRpcTextMode) => void;
  readonly templateAriaLabel: string;
  readonly templatePlaceholder: string;
  readonly templateValue: string;
  readonly onTemplateChange: (next: string) => void;
}) {
  const m = useMessages();
  const setting = useSearchableSetting();

  return (
    <SettingsRow
      {...setting(settingId)}
      description={description}
      control={
        <div className="w-full sm:w-44">
          <Select
            value={mode}
            onValueChange={(value) => {
              if (isDiscordRpcTextMode(value)) {
                onModeChange(value);
              }
            }}
          >
            <SelectTrigger size="sm" className="w-full min-w-0" aria-label={selectAriaLabel}>
              <SelectValue>{m(TEXT_MODE_LABELS[mode])}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {DISCORD_RPC_TEXT_MODES.map((option) => (
                <SelectItem key={option} value={option}>
                  {m(TEXT_MODE_LABELS[option])}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
      }
    >
      {mode === "custom" ? (
        <div className="mt-3 mb-2 space-y-2">
          <Input
            size="sm"
            maxLength={MAX_DISCORD_RPC_TEXT_LENGTH}
            aria-label={templateAriaLabel}
            placeholder={templatePlaceholder}
            value={templateValue}
            onChange={(event) =>
              onTemplateChange(event.target.value.slice(0, MAX_DISCORD_RPC_TEXT_LENGTH))
            }
          />
          <TemplateVariableChips
            onInsert={(token) => {
              const next = appendTemplateToken(templateValue, token);
              if (next !== null) {
                onTemplateChange(next);
              }
            }}
          />
        </div>
      ) : null}
    </SettingsRow>
  );
}

export function DiscordRpcDisplaySection({
  settings,
  onPatch,
}: {
  readonly settings: DiscordRpcSettings;
  readonly onPatch: (patch: Partial<DiscordRpcSettings>) => void;
}) {
  const gt = useGT();
  const setting = useSearchableSetting();

  return (
    <SettingsSection id="discord-rpc-display" title={gt("Display & custom templates")}>
      <TemplateModeRow
        settingId="discord-rpc-details-mode"
        description={gt("Primary line shown beneath ZeroCode in your Discord activity.")}
        selectAriaLabel={gt("Details line")}
        mode={settings.detailsMode}
        onModeChange={(detailsMode) => onPatch({ detailsMode })}
        templateAriaLabel={gt("Custom details template")}
        templatePlaceholder={gt("Working on {project}", { project: "{project}" })}
        templateValue={settings.customDetailsTemplate}
        onTemplateChange={(customDetailsTemplate) => onPatch({ customDetailsTemplate })}
      />

      <TemplateModeRow
        settingId="discord-rpc-state-mode"
        description={gt("Secondary line shown beneath the details line.")}
        selectAriaLabel={gt("State line")}
        mode={settings.stateMode}
        onModeChange={(stateMode) => onPatch({ stateMode })}
        templateAriaLabel={gt("Custom state template")}
        // oxlint-disable-next-line zerocode/no-untranslated-copy -- template variable syntax example
        templatePlaceholder="{status} · {provider} ({model})"
        templateValue={settings.customStateTemplate}
        onTemplateChange={(customStateTemplate) => onPatch({ customStateTemplate })}
      />

      <SettingsRow
        {...setting("discord-rpc-idle-text")}
        description={gt("Text displayed when you are idle and presence remains visible.")}
        control={
          <div className="w-full sm:w-56">
            <Input
              size="sm"
              maxLength={MAX_DISCORD_RPC_TEXT_LENGTH}
              aria-label={gt("Idle status text")}
              placeholder={gt("Idle in ZeroCode")}
              value={settings.idleText}
              onChange={(event) =>
                onPatch({
                  idleText: event.target.value.slice(0, MAX_DISCORD_RPC_TEXT_LENGTH),
                })
              }
            />
          </div>
        }
      />
    </SettingsSection>
  );
}
