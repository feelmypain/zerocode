import { DEFAULT_UI_STYLE } from "@zerocode/contracts/settings";

import { useAppearancePreferences } from "../../features/settings/appearance/AppearancePreferencesProvider";
import { resolveMobileUiStyleTokens } from "../../lib/designTokens";

export function useControlTheme() {
  const {
    themeId,
    themeAppearance,
    themeVariables,
    systemColorsActive,
    appearance,
    uiStyle = DEFAULT_UI_STYLE,
    uiStyleTokens = resolveMobileUiStyleTokens(uiStyle),
  } = useAppearancePreferences();
  return {
    themeId,
    colorScheme: themeAppearance,
    colors: themeVariables,
    systemColorsActive,
    fontSize: appearance.baseFontSize,
    uiStyle,
    uiStyleTokens,
  };
}
