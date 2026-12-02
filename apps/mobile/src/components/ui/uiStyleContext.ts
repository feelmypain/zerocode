import { DEFAULT_UI_STYLE, type UiStyle } from "@zerocode/contracts/settings";
import { createContext, use } from "react";

import { resolveMobileUiStyleTokens, type MobileUiStyleTokens } from "../../lib/designTokens";

export const UiStyleContext = createContext<UiStyle>(DEFAULT_UI_STYLE);
export const UiStyleTokensContext = createContext<MobileUiStyleTokens | null>(null);

export function useOptionalUiStyleTokens(): MobileUiStyleTokens | null {
  return use(UiStyleTokensContext);
}

export function useUiStyle(): {
  readonly uiStyle: UiStyle;
  readonly uiStyleTokens: MobileUiStyleTokens;
} {
  const uiStyle = use(UiStyleContext);
  const uiStyleTokens = use(UiStyleTokensContext) ?? resolveMobileUiStyleTokens(uiStyle);
  return { uiStyle, uiStyleTokens };
}
