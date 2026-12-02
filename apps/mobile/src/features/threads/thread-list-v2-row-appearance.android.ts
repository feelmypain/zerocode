import { DEFAULT_UI_STYLE, type UiStyle } from "@zerocode/contracts/settings";
import { msg } from "gt-react-native";
import type { ViewStyle } from "react-native";

import { m, type MessageResolver } from "../../i18n/messages";
import type { MobileUiStyleTokens } from "../../lib/designTokens";
import type { MobileThemeVariables } from "../../lib/mobileTheme";

export interface ThreadListV2RowAppearanceOptions {
  readonly uiStyle?: UiStyle | undefined;
  readonly uiStyleTokens?: MobileUiStyleTokens | undefined;
  readonly primaryColor?: string | undefined;
  readonly borderColor?: string | undefined;
}

export const THREAD_LIST_V2_MONO_FONT = "monospace";
export const THREAD_LIST_V2_ROW_CONTENT_CLASS_NAME = "px-3 py-2.5";
export const THREAD_LIST_V2_ROW_DIVIDERS = false;
export const THREAD_LIST_V2_SIDEBAR_ROW_STYLE = {
  borderRadius: 20,
  paddingHorizontal: 12,
  paddingVertical: 10,
} satisfies ViewStyle;
export const THREAD_LIST_V2_SIDEBAR_ROW_CONTAINER_STYLE = {
  borderRadius: 20,
  overflow: "hidden",
  marginHorizontal: 8,
  marginVertical: 2,
} satisfies ViewStyle;

export const selectedThreadRowColors = {
  foregroundClassName: "text-thread-selected-foreground",
  mutedForegroundClassName: "text-thread-selected-foreground-muted",
  iconTintClassName: "accent-thread-selected-foreground",
  mutedIconTintClassName: "accent-thread-selected-foreground-muted",
};

export function getThreadListV2NewBranchMenuTitle(branch: string, resolve: MessageResolver = m) {
  return resolve(msg("New thread on {branch}", { branch }));
}

export function getThreadListV2RowAppearance(
  theme: MobileThemeVariables,
  sidebarPane: boolean,
  selected: boolean,
  options?: ThreadListV2RowAppearanceOptions,
) {
  const uiStyle = options?.uiStyle ?? DEFAULT_UI_STYLE;
  const primaryColor = options?.primaryColor ?? theme["--color-primary"];
  const borderColor = options?.borderColor ?? theme["--color-border"];
  const selectedBackgroundColor = theme["--color-thread-selected"];
  const backgroundColor = theme[sidebarPane ? "--color-drawer" : "--color-screen"];
  const rowRadius =
    uiStyle === "cli" || uiStyle === "square"
      ? 0
      : uiStyle === "minimalist"
        ? 6
        : THREAD_LIST_V2_SIDEBAR_ROW_STYLE.borderRadius;
  const selectedFrameStyle: ViewStyle | undefined = !selected
    ? undefined
    : uiStyle === "cli"
      ? {
          borderStartWidth: 2,
          ...(primaryColor !== undefined ? { borderStartColor: primaryColor } : null),
        }
      : uiStyle === "square"
        ? {
            borderWidth: 1,
            ...(borderColor !== undefined ? { borderColor } : null),
            borderStartWidth: 3,
            ...(primaryColor !== undefined ? { borderStartColor: primaryColor } : null),
          }
        : uiStyle === "minimalist"
          ? { borderWidth: 0 }
          : undefined;
  const style: ViewStyle = {
    backgroundColor: selected ? selectedBackgroundColor : backgroundColor,
    borderRadius: rowRadius,
    ...selectedFrameStyle,
  };
  const swipeContainerStyle: ViewStyle =
    uiStyle === "default"
      ? THREAD_LIST_V2_SIDEBAR_ROW_CONTAINER_STYLE
      : { ...THREAD_LIST_V2_SIDEBAR_ROW_CONTAINER_STYLE, borderRadius: rowRadius };

  return {
    className: undefined,
    interactionClassName: sidebarPane ? "bg-thread-hover" : "bg-row-hover",
    interactionOpacity: selected ? 0 : 1,
    foregroundClassName: sidebarPane ? "text-drawer-foreground" : "text-foreground",
    mutedForegroundClassName: sidebarPane
      ? "text-drawer-foreground-muted"
      : "text-foreground-muted",
    tertiaryForegroundClassName: sidebarPane
      ? "text-drawer-foreground-muted"
      : "text-foreground-tertiary",
    mutedIconTintClassName: sidebarPane
      ? "accent-drawer-foreground-muted"
      : "accent-foreground-muted",
    tertiaryIconTintClassName: sidebarPane
      ? "accent-drawer-foreground-muted"
      : "accent-foreground-tertiary",
    style,
    cardStyle: sidebarPane ? { ...THREAD_LIST_V2_SIDEBAR_ROW_STYLE, ...style } : style,
    swipeContainerStyle,
    swipeBackgroundColor: backgroundColor,
    providerIconSurfaceColor: selected ? selectedBackgroundColor : backgroundColor,
  };
}
