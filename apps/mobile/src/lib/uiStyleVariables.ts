import type { UiStyle } from "@zerocode/contracts/settings";

import {
  flattenThemeColor,
  themeColorWithAlpha,
  themeColorWithContrast,
  type MobileThemeAppearance,
  type MobileThemeVariables,
} from "./mobileTheme";

export type MobileUiStyleScopedVariables = Readonly<Record<string, string | number>>;

export const MOBILE_DEFAULT_FONT_VARIABLES = {
  "--font-sans": "DMSans-Regular",
  "--font-medium": "DMSans-Medium",
  "--font-bold": "DMSans-Bold",
} as const satisfies MobileUiStyleScopedVariables;

export const MOBILE_DEFAULT_RADIUS_VARIABLES = {
  "--radius-xs": 2,
  "--radius-sm": 4,
  "--radius-md": 6,
  "--radius-lg": 8,
  "--radius-xl": 12,
  "--radius-2xl": 16,
  "--radius-3xl": 24,
  "--radius-4xl": 32,
} as const satisfies MobileUiStyleScopedVariables;

const ZERO_RADIUS_VARIABLES = {
  "--radius-xs": 0,
  "--radius-sm": 0,
  "--radius-md": 0,
  "--radius-lg": 0,
  "--radius-xl": 0,
  "--radius-2xl": 0,
  "--radius-3xl": 0,
  "--radius-4xl": 0,
} as const satisfies MobileUiStyleScopedVariables;

const MINIMALIST_RADIUS_VARIABLES = {
  "--radius-xs": 2,
  "--radius-sm": 4,
  "--radius-md": 6,
  "--radius-lg": 8,
  "--radius-xl": 10,
  "--radius-2xl": 12,
  "--radius-3xl": 14,
  "--radius-4xl": 16,
} as const satisfies MobileUiStyleScopedVariables;

function mixColors(foreground: string, alpha: number, background: string): string {
  const flatBackground = flattenThemeColor(background, background);
  const flatForeground = flattenThemeColor(foreground, flatBackground);
  return flattenThemeColor(themeColorWithAlpha(flatForeground, alpha), flatBackground);
}

function resolveMonoFontFamily(platform: string): string {
  return platform === "ios" ? "ui-monospace" : "monospace";
}

export function resolveUiStyleThemeVariables(
  baseVariables: MobileThemeVariables,
  uiStyle: UiStyle,
  appearance: MobileThemeAppearance,
): MobileThemeVariables {
  if (uiStyle === "default") {
    return baseVariables;
  }

  const isDark = appearance === "dark";
  const screen = baseVariables["--color-screen"];
  const foreground = baseVariables["--color-foreground"];
  const card = baseVariables["--color-card"];

  if (uiStyle === "cli") {
    const border = mixColors(foreground, isDark ? 0.18 : 0.2, screen);
    const inputBorder = mixColors(foreground, isDark ? 0.24 : 0.26, screen);
    const borderSubtle = mixColors(foreground, isDark ? 0.13 : 0.14, screen);
    const separator = mixColors(foreground, 0.12, screen);
    const drawer = mixColors(foreground, isDark ? 0.03 : 0.04, screen);
    const flatSurface = isDark ? screen : card;
    const header = flattenThemeColor(baseVariables["--color-header"], screen);
    const threadSelected = mixColors(
      baseVariables["--color-primary"],
      isDark ? 0.18 : 0.12,
      drawer,
    );
    const userBubble = mixColors(
      baseVariables["--color-primary"],
      isDark ? 0.09 : 0.06,
      flatSurface,
    );

    return {
      ...baseVariables,
      "--color-border": border,
      "--color-border-subtle": borderSubtle,
      "--color-separator": separator,
      "--color-secondary-border": border,
      "--color-input-border": inputBorder,
      "--color-drawer": drawer,
      "--color-drawer-border": border,
      "--color-header": header,
      "--color-header-border": border,
      "--color-sheet": baseVariables["--color-sheet-solid"],
      "--color-card-translucent": card,
      "--color-composer-panel": screen,
      "--color-composer-surface": flatSurface,
      "--color-composer-border": border,
      "--color-glass-surface": flatSurface,
      "--color-glass-fallback": flatSurface,
      "--color-thread-selected": threadSelected,
      "--color-thread-selected-foreground": baseVariables["--color-drawer-foreground"],
      "--color-thread-selected-foreground-muted": themeColorWithContrast(
        baseVariables["--color-drawer-foreground-muted"],
        threadSelected,
      ),
      "--color-user-bubble": userBubble,
      "--color-user-bubble-foreground": foreground,
      "--color-user-bubble-foreground-muted": baseVariables["--color-foreground-muted"],
    };
  }

  if (uiStyle === "square") {
    const border = mixColors(foreground, isDark ? 0.18 : 0.15, screen);
    const inputBorder = mixColors(foreground, isDark ? 0.24 : 0.22, screen);
    const borderSubtle = mixColors(foreground, isDark ? 0.13 : 0.11, screen);
    const separator = mixColors(foreground, isDark ? 0.12 : 0.1, screen);
    const composerSurface = flattenThemeColor(baseVariables["--color-composer-surface"], screen);
    const glassFallback = flattenThemeColor(baseVariables["--color-glass-fallback"], screen);
    const header = flattenThemeColor(baseVariables["--color-header"], screen);

    return {
      ...baseVariables,
      "--color-border": border,
      "--color-border-subtle": borderSubtle,
      "--color-separator": separator,
      "--color-secondary-border": border,
      "--color-input-border": inputBorder,
      "--color-drawer-border": border,
      "--color-header": header,
      "--color-header-border": border,
      "--color-sheet": baseVariables["--color-sheet-solid"],
      "--color-card-translucent": card,
      "--color-composer-panel": screen,
      "--color-composer-surface": composerSurface,
      "--color-composer-border": border,
      "--color-glass-surface": card,
      "--color-glass-fallback": glassFallback,
    };
  }

  // Minimalist: unified quiet canvas with whisper-faint framing.
  const softBorder = mixColors(foreground, isDark ? 0.1 : 0.08, screen);
  const softSubtleBorder = mixColors(foreground, isDark ? 0.07 : 0.055, screen);
  const composerBorder = mixColors(foreground, isDark ? 0.12 : 0.1, screen);
  const groupedCard = mixColors(foreground, isDark ? 0.035 : 0.025, screen);
  const userBubble = mixColors(foreground, isDark ? 0.05 : 0.035, screen);
  const threadHover = mixColors(foreground, isDark ? 0.035 : 0.025, screen);
  const threadSelected = mixColors(foreground, isDark ? 0.055 : 0.04, screen);

  return {
    ...baseVariables,
    "--color-border": softBorder,
    "--color-border-subtle": softSubtleBorder,
    "--color-separator": softSubtleBorder,
    "--color-secondary-border": softBorder,
    "--color-input-border": composerBorder,
    "--color-grouped-card": groupedCard,
    "--color-drawer": screen,
    "--color-drawer-border": "transparent",
    "--color-drawer-foreground": foreground,
    "--color-drawer-foreground-muted": baseVariables["--color-foreground-muted"],
    "--color-header": screen,
    "--color-header-border": "transparent",
    "--color-header-foreground": foreground,
    "--color-sheet": screen,
    "--color-sheet-solid": screen,
    "--color-card-translucent": screen,
    "--color-composer-panel": screen,
    "--color-composer-surface": screen,
    "--color-composer-border": composerBorder,
    "--color-glass-surface": screen,
    "--color-glass-fallback": screen,
    "--color-thread-hover": threadHover,
    "--color-thread-selected": threadSelected,
    "--color-thread-selected-foreground": foreground,
    "--color-thread-selected-foreground-muted": themeColorWithContrast(
      baseVariables["--color-foreground-muted"],
      threadSelected,
    ),
    "--color-user-bubble": userBubble,
    "--color-user-bubble-foreground": foreground,
    "--color-user-bubble-foreground-muted": baseVariables["--color-foreground-muted"],
  };
}

export function resolveUiStyleScopedVariables(
  baseVariables: MobileThemeVariables,
  uiStyle: UiStyle,
  appearance: MobileThemeAppearance,
  platform = "ios",
): MobileUiStyleScopedVariables {
  if (uiStyle === "default") {
    return baseVariables;
  }

  const themedColors = resolveUiStyleThemeVariables(baseVariables, uiStyle, appearance);

  if (uiStyle === "cli") {
    const monoFont = resolveMonoFontFamily(platform);
    return {
      ...themedColors,
      "--font-sans": monoFont,
      "--font-medium": monoFont,
      "--font-bold": monoFont,
      ...ZERO_RADIUS_VARIABLES,
    };
  }

  if (uiStyle === "square") {
    return {
      ...themedColors,
      ...ZERO_RADIUS_VARIABLES,
    };
  }

  return {
    ...themedColors,
    ...MINIMALIST_RADIUS_VARIABLES,
  };
}

/**
 * Isolates style previews nested inside the app's root `<ScopedVariables>` by explicitly
 * restoring default font and radius tokens whenever the previewed style does not override them.
 */
export function resolveUiStylePreviewVariables(
  baseVariables: MobileThemeVariables,
  uiStyle: UiStyle,
  appearance: MobileThemeAppearance,
  platform = "ios",
): MobileUiStyleScopedVariables {
  return {
    ...MOBILE_DEFAULT_FONT_VARIABLES,
    ...MOBILE_DEFAULT_RADIUS_VARIABLES,
    ...resolveUiStyleScopedVariables(baseVariables, uiStyle, appearance, platform),
  };
}
