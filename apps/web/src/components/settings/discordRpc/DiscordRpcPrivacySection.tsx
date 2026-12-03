import {
  DISCORD_RPC_PRIVACY_PRESETS,
  MAX_DISCORD_RPC_HIDDEN_PROJECTS,
  type DiscordRpcPrivacyPreset,
  type DiscordRpcSettings,
} from "@zerocode/contracts/discord-rpc";
import {
  applyDiscordRpcPrivacyPreset,
  isProjectHiddenByDiscordPrivacy,
  withDiscordRpcPrivacyFlag,
  type DiscordRpcPrivacyFlagKey,
} from "@zerocode/shared/discordRpc";
import { T, useGT, useMessages } from "gt-react";
import { CheckIcon, PlusIcon, XIcon } from "lucide-react";
import { useId, useState, type KeyboardEvent } from "react";

import { cn } from "../../../lib/utils";
import { useProjects } from "../../../state/entities";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { Switch } from "../../ui/switch";
import { SettingsRow, SettingsSection } from "../settingsLayout";
import { useSearchableSetting } from "../settingsSearch";
import {
  PRIVACY_PRESET_DESCRIPTIONS,
  PRIVACY_PRESET_LABELS,
  PRIVACY_SWITCH_ROWS,
  addHiddenProjectPatternToSettings,
  removeHiddenProjectPatternFromSettings,
  toggleHiddenProjectPatternInSettings,
} from "./discordRpcSettingsConfig";

export function DiscordRpcPrivacySection({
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
  const projects = useProjects();
  const presetGroupId = useId();
  const [hiddenPatternDraft, setHiddenPatternDraft] = useState("");

  const uniqueLoadedProjectNames = Array.from(
    new Set(projects.map((project) => project.title.trim()).filter((title) => title.length > 0)),
  ).toSorted((left, right) => left.localeCompare(right));

  const selectPrivacyPreset = (preset: DiscordRpcPrivacyPreset) => {
    if (preset === "custom") {
      onPatch({ privacyPreset: "custom" });
      return;
    }
    onReplace(applyDiscordRpcPrivacyPreset(settings, preset));
  };

  const handlePresetRadioKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    currentIndex: number,
  ) => {
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      nextIndex = (currentIndex + 1) % DISCORD_RPC_PRIVACY_PRESETS.length;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      nextIndex =
        (currentIndex - 1 + DISCORD_RPC_PRIVACY_PRESETS.length) %
        DISCORD_RPC_PRIVACY_PRESETS.length;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    const nextPreset = DISCORD_RPC_PRIVACY_PRESETS[nextIndex];
    if (!nextPreset) return;
    selectPrivacyPreset(nextPreset);
    const nextButton = event.currentTarget
      .closest<HTMLElement>('[role="radiogroup"]')
      ?.querySelector<HTMLButtonElement>(`[data-discord-privacy-preset="${nextPreset}"]`);
    nextButton?.focus();
  };

  const togglePrivacyFlag = <K extends DiscordRpcPrivacyFlagKey>(
    key: K,
    checked: DiscordRpcSettings[K],
  ) => {
    onReplace(withDiscordRpcPrivacyFlag(settings, key, checked));
  };

  const addHiddenPattern = (rawPattern: string) => {
    const result = addHiddenProjectPatternToSettings(settings, rawPattern);
    if (result.added) {
      onReplace(result.next);
    }
    if (result.clearDraft) {
      setHiddenPatternDraft("");
    }
  };

  const removeHiddenPattern = (pattern: string) => {
    onReplace(removeHiddenProjectPatternFromSettings(settings, pattern));
  };

  const toggleLoadedProjectHidden = (projectName: string) => {
    onReplace(toggleHiddenProjectPatternInSettings(settings, projectName));
  };

  return (
    <SettingsSection id="discord-rpc-privacy" title={gt("Privacy")}>
      <SettingsRow
        {...setting("discord-rpc-privacy-preset")}
        description={gt(
          "Choose a preset or toggle individual fields below to control what Discord displays.",
        )}
      >
        <div
          role="radiogroup"
          aria-label={gt("Privacy preset")}
          className="mt-3 mb-2 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4"
        >
          {DISCORD_RPC_PRIVACY_PRESETS.map((preset, index) => {
            const isActive = settings.privacyPreset === preset;
            const labelId = `${presetGroupId}-${preset}-label`;
            const descriptionId = `${presetGroupId}-${preset}-description`;
            return (
              <button
                key={preset}
                type="button"
                role="radio"
                aria-checked={isActive}
                aria-labelledby={labelId}
                aria-describedby={descriptionId}
                data-discord-privacy-preset={preset}
                onClick={() => selectPrivacyPreset(preset)}
                onKeyDown={(event) => handlePresetRadioKeyDown(event, index)}
                className={cn(
                  "flex cursor-pointer flex-col gap-1 rounded-lg border p-2.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  isActive
                    ? "border-primary bg-accent/30 ring-1 ring-inset ring-primary/30"
                    : "border-border/70 bg-background/60 hover:border-border hover:bg-accent/15",
                )}
              >
                <div className="flex items-center justify-between gap-1.5">
                  <span
                    id={labelId}
                    className={cn(
                      "text-xs font-medium",
                      isActive ? "text-foreground" : "text-foreground/85",
                    )}
                  >
                    {m(PRIVACY_PRESET_LABELS[preset])}
                  </span>
                  {isActive ? (
                    <span
                      aria-hidden="true"
                      className="flex size-4 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground"
                    >
                      <CheckIcon className="size-2.5" strokeWidth={2.75} />
                    </span>
                  ) : null}
                </div>
                <span id={descriptionId} className="text-2xs leading-snug text-muted-foreground">
                  {m(PRIVACY_PRESET_DESCRIPTIONS[preset])}
                </span>
              </button>
            );
          })}
        </div>
      </SettingsRow>

      {PRIVACY_SWITCH_ROWS.map((row) => {
        const rowSetting = setting(row.settingId);
        return (
          <SettingsRow
            key={row.settingId}
            {...rowSetting}
            description={m(row.description)}
            control={
              <Switch
                checked={settings[row.flagKey]}
                aria-label={rowSetting.title}
                onCheckedChange={(checked) => togglePrivacyFlag(row.flagKey, checked)}
              />
            }
          />
        );
      })}

      <SettingsRow
        {...setting("discord-rpc-hidden-projects")}
        description={gt(
          "Projects matching an exact name or wildcard pattern (such as client-*) are masked on Discord.",
        )}
      >
        <div className="mt-3 mb-2 space-y-3">
          <div className="flex items-center gap-2">
            <div className="min-w-0 flex-1">
              <Input
                size="sm"
                maxLength={128}
                aria-label={gt("Add hidden project pattern")}
                placeholder={gt("Project name or pattern, e.g. client-*")}
                value={hiddenPatternDraft}
                onChange={(event) => setHiddenPatternDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing) return;
                  if (event.key === "Enter") {
                    event.preventDefault();
                    addHiddenPattern(hiddenPatternDraft);
                  }
                }}
              />
            </div>
            <Button
              size="sm"
              variant="outline"
              disabled={
                hiddenPatternDraft.trim().length === 0 ||
                settings.hiddenProjectNames.length >= MAX_DISCORD_RPC_HIDDEN_PROJECTS
              }
              onClick={() => addHiddenPattern(hiddenPatternDraft)}
            >
              <PlusIcon className="size-3.5" />
              <T>Add</T>
            </Button>
          </div>

          {settings.hiddenProjectNames.length > 0 ? (
            <div className="flex flex-wrap gap-1.5" data-discord-hidden-project-rules>
              {settings.hiddenProjectNames.map((pattern) => (
                <span
                  key={pattern}
                  className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-secondary/70 py-0.5 ps-2 pe-1 text-xs text-secondary-foreground"
                >
                  <span className="font-mono">{pattern}</span>
                  <Button
                    size="icon-tiny"
                    variant="ghost-muted"
                    aria-label={gt("Remove hidden project rule {pattern}", { pattern })}
                    onClick={() => removeHiddenPattern(pattern)}
                  >
                    <XIcon className="size-3" />
                  </Button>
                </span>
              ))}
            </div>
          ) : null}

          {uniqueLoadedProjectNames.length > 0 ? (
            <div className="space-y-1.5">
              <p className="text-xs text-muted-foreground">
                <T>Quick hide loaded projects:</T>
              </p>
              <div className="flex flex-wrap gap-1.5">
                {uniqueLoadedProjectNames.map((projectName) => {
                  const isHidden = isProjectHiddenByDiscordPrivacy(
                    projectName,
                    settings.hiddenProjectNames,
                  );
                  const hasExactRule = settings.hiddenProjectNames.some(
                    (entry) => entry.toLowerCase() === projectName.toLowerCase(),
                  );
                  return (
                    <Button
                      key={projectName}
                      size="xs"
                      variant={isHidden ? "secondary" : "outline"}
                      aria-pressed={isHidden}
                      disabled={isHidden && !hasExactRule}
                      onClick={() => toggleLoadedProjectHidden(projectName)}
                    >
                      {isHidden ? <CheckIcon className="size-3" /> : null}
                      <span>{projectName}</span>
                    </Button>
                  );
                })}
              </div>
            </div>
          ) : null}
        </div>
      </SettingsRow>

      <SettingsRow
        {...setting("discord-rpc-hidden-placeholder")}
        description={gt("Label shown in place of a masked project name.")}
        control={
          <div className="w-full sm:w-56">
            <Input
              size="sm"
              maxLength={64}
              aria-label={gt("Private project placeholder")}
              placeholder={gt("Private project")}
              value={settings.hiddenProjectPlaceholder}
              onChange={(event) =>
                onPatch({
                  hiddenProjectPlaceholder: event.target.value.slice(0, 64),
                })
              }
            />
          </div>
        }
      />
    </SettingsSection>
  );
}
