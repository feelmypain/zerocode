import { DEFAULT_UNIFIED_SETTINGS, UI_STYLES, type UiStyle } from "@zerocode/contracts/settings";
import { msg, useGT, useMessages } from "gt-react";
import { CheckIcon } from "lucide-react";
import { useId, type KeyboardEvent } from "react";

import { cn } from "../../lib/utils";
import { SettingResetButton, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

export const UI_STYLE_LABELS: Record<UiStyle, string> = {
  default: msg("Default"),
  cli: msg("CLI"),
  square: msg("Square"),
  minimalist: msg("Minimalist"),
};

const UI_STYLE_DESCRIPTIONS: Record<UiStyle, string> = {
  default: msg("Balanced rounded surfaces and glass."),
  cli: msg("Monospace terminal frames and prompts."),
  square: msg("Sharp rectangular edges and flat borders."),
  minimalist: msg("Quiet, borderless canvas with extra space."),
};

function UiStyleWireframe({ style }: { readonly style: UiStyle }) {
  if (style === "cli") {
    return (
      <span
        aria-hidden="true"
        className="relative flex aspect-[16/10] w-full overflow-hidden rounded-none border border-border bg-background font-mono"
        data-ui-style-preview="cli"
      >
        <span className="flex w-[28%] shrink-0 flex-col gap-1 border-r border-border bg-sidebar p-1.5">
          <span className="flex items-center gap-0.5 text-5xs leading-none font-bold text-primary">
            <span>{"$"}</span>
            <span className="h-[3px] flex-1 rounded-none bg-foreground/30" />
          </span>
          <span className="flex items-center gap-0.5 text-5xs leading-none font-bold text-primary">
            <span>{">"}</span>
            <span className="h-[3px] flex-1 rounded-none bg-foreground/50" />
          </span>
          <span className="h-[3px] w-4/5 rounded-none bg-muted-foreground/25" />
          <span className="h-[3px] w-3/5 rounded-none bg-muted-foreground/15" />
        </span>
        <span className="flex min-w-0 flex-1 flex-col justify-between p-1.5">
          <span className="flex flex-col gap-1">
            <span className="flex items-center gap-1 text-4xs leading-none font-bold text-primary">
              <span>{">"}</span>
              <span className="h-1 w-[62%] rounded-none bg-foreground/45" />
            </span>
            <span className="ml-2 h-[3px] w-[72%] rounded-none bg-muted-foreground/30" />
            <span className="ml-2 h-[3px] w-[50%] rounded-none bg-muted-foreground/20" />
          </span>
          <span className="flex items-center justify-between gap-1 rounded-none border border-border bg-card px-1 py-0.5">
            <span className="flex min-w-0 flex-1 items-center gap-1 text-5xs leading-none font-bold text-primary">
              <span>{"$"}</span>
              <span className="h-[3px] w-[52%] rounded-none bg-muted-foreground/35" />
            </span>
            <span className="size-2 shrink-0 rounded-none bg-primary" />
          </span>
        </span>
      </span>
    );
  }

  if (style === "square") {
    return (
      <span
        aria-hidden="true"
        className="relative flex aspect-[16/10] w-full overflow-hidden rounded-none border border-border bg-background"
        data-ui-style-preview="square"
      >
        <span className="flex w-[26%] shrink-0 flex-col gap-1 border-r border-border bg-sidebar p-1.5">
          <span className="h-1.5 w-full rounded-none border border-border bg-card" />
          <span className="flex h-2 w-full items-stretch rounded-none bg-accent">
            <span className="w-[2.5px] shrink-0 bg-primary" />
            <span className="my-auto ml-1 h-[3px] w-3/5 rounded-none bg-foreground/40" />
          </span>
          <span className="h-1 w-4/5 rounded-none bg-muted-foreground/25" />
          <span className="h-1 w-3/5 rounded-none bg-muted-foreground/15" />
        </span>
        <span className="flex min-w-0 flex-1 flex-col justify-between p-1.5">
          <span className="flex flex-col gap-1">
            <span className="h-2.5 w-[48%] self-end rounded-none border border-border bg-message" />
            <span className="h-1 w-[64%] rounded-none bg-foreground/25" />
            <span className="h-1 w-[44%] rounded-none bg-foreground/15" />
          </span>
          <span className="flex items-center justify-between gap-1 rounded-none border border-border bg-card px-1 py-1">
            <span className="h-1 w-[44%] rounded-none bg-muted-foreground/30" />
            <span className="size-2.5 shrink-0 rounded-none bg-primary" />
          </span>
        </span>
      </span>
    );
  }

  if (style === "minimalist") {
    return (
      <span
        aria-hidden="true"
        className="relative flex aspect-[16/10] w-full flex-col justify-between overflow-hidden rounded-lg border border-border/40 bg-background p-2"
        data-ui-style-preview="minimalist"
      >
        <span className="flex items-center gap-1">
          <span className="size-1 rounded-full bg-muted-foreground/30" />
          <span className="size-1 rounded-full bg-muted-foreground/15" />
        </span>
        <span className="mx-auto flex w-[76%] flex-col gap-1.5">
          <span className="h-2 w-[46%] self-end rounded-sm bg-muted/80" />
          <span className="h-[3px] w-[64%] rounded-full bg-foreground/20" />
          <span className="h-[3px] w-[42%] rounded-full bg-foreground/12" />
        </span>
        <span className="mx-auto flex w-[80%] items-center justify-between border-t border-border/45 pt-1">
          <span className="h-[3px] w-[40%] rounded-full bg-muted-foreground/25" />
          <span className="size-2 shrink-0 rounded-full bg-primary/80" />
        </span>
      </span>
    );
  }

  return (
    <span
      aria-hidden="true"
      className="relative flex aspect-[16/10] w-full overflow-hidden rounded-lg border border-border/70 bg-background"
      data-ui-style-preview="default"
    >
      <span className="flex w-[26%] shrink-0 flex-col gap-1 border-r border-sidebar-border/80 bg-sidebar p-1.5">
        <span className="h-1.5 w-4/5 rounded-xs border border-border/60 bg-card" />
        <span className="h-1.5 w-full rounded-xs bg-accent" />
        <span className="h-1 w-4/5 rounded-full bg-muted-foreground/25" />
        <span className="h-1 w-3/5 rounded-full bg-muted-foreground/15" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col justify-between p-1.5">
        <span className="flex flex-col gap-1">
          <span className="h-2.5 w-[46%] self-end rounded-md border border-border/40 bg-message" />
          <span className="h-1 w-[62%] rounded-full bg-foreground/22" />
          <span className="h-1 w-[46%] rounded-full bg-foreground/14" />
        </span>
        <span className="flex items-center justify-between gap-1 rounded-md border border-border/70 bg-card/90 px-1.5 py-1 shadow-xs/5">
          <span className="h-1 w-[42%] rounded-full bg-muted-foreground/30" />
          <span className="size-2.5 shrink-0 rounded-full bg-primary" />
        </span>
      </span>
    </span>
  );
}

export function UiStyleSettings() {
  const gt = useGT();
  const m = useMessages();
  const searchableSetting = useSearchableSetting();
  const searchable = searchableSetting("ui-style");
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const groupId = useId();
  const isDirty = settings.uiStyle !== DEFAULT_UNIFIED_SETTINGS.uiStyle;

  const handleRadioKeyDown = (event: KeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      nextIndex = (currentIndex + 1) % UI_STYLES.length;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      nextIndex = (currentIndex - 1 + UI_STYLES.length) % UI_STYLES.length;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    const nextStyle = UI_STYLES[nextIndex];
    if (!nextStyle) return;
    updateSettings({ uiStyle: nextStyle });
    const nextButton = event.currentTarget
      .closest<HTMLElement>('[role="radiogroup"]')
      ?.querySelector<HTMLButtonElement>(`[data-ui-style-option="${nextStyle}"]`);
    nextButton?.focus();
  };

  return (
    <SettingsSection
      id="appearance-ui-style"
      title={searchable.title}
      variant="plain"
      titleAction={
        isDirty ? (
          <SettingResetButton
            ariaLabel={gt("Reset interface style to default")}
            onClick={() => updateSettings({ uiStyle: DEFAULT_UNIFIED_SETTINGS.uiStyle })}
          />
        ) : null
      }
    >
      <div
        aria-label={searchable.title}
        className="grid grid-cols-2 gap-2.5 sm:grid-cols-4"
        id={searchable.id}
        role="radiogroup"
      >
        {UI_STYLES.map((style, index) => {
          const isActive = settings.uiStyle === style;
          const labelId = `${groupId}-${style}-label`;
          const descriptionId = `${groupId}-${style}-description`;
          return (
            <button
              aria-checked={isActive}
              aria-describedby={descriptionId}
              aria-labelledby={labelId}
              className={cn(
                "group flex cursor-pointer flex-col items-stretch gap-2 rounded-xl border p-2 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                isActive
                  ? "border-primary bg-accent/30 ring-1 ring-inset ring-primary/30"
                  : "border-border/70 bg-card/60 hover:border-border hover:bg-accent/15",
              )}
              data-ui-style-option={style}
              key={style}
              onClick={() => updateSettings({ uiStyle: style })}
              onKeyDown={(event) => handleRadioKeyDown(event, index)}
              role="radio"
              type="button"
            >
              <UiStyleWireframe style={style} />
              <div className="flex flex-col gap-0.5 px-0.5">
                <div className="flex items-center justify-between gap-1.5">
                  <span
                    className={cn(
                      "truncate text-xs font-medium",
                      isActive ? "text-foreground" : "text-foreground/85",
                    )}
                    id={labelId}
                  >
                    {m(UI_STYLE_LABELS[style])}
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
                <span
                  className="line-clamp-2 text-2xs leading-snug text-muted-foreground"
                  id={descriptionId}
                >
                  {m(UI_STYLE_DESCRIPTIONS[style])}
                </span>
              </div>
            </button>
          );
        })}
      </div>
    </SettingsSection>
  );
}
