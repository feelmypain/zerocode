import { DEFAULT_UI_STYLE, type UiStyle } from "@zerocode/contracts/settings";

export const MOBILE_SHAPE = {
  group: { ios: 24, android: 28 },
  toast: 26,
  glass: 32,
} as const;

export const MOBILE_MOTION = {
  adjust: 120,
  enter: 200,
  exit: 150,
} as const;

export interface MobileUiStyleTokens {
  readonly cardRadius: number;
  readonly controlRadius: number;
  readonly borderWidth: number;
  readonly preferMonospace: boolean;
  readonly flatSurface: boolean;
}

const MOBILE_UI_STYLE_TOKENS: Readonly<Record<UiStyle, MobileUiStyleTokens>> = {
  default: {
    cardRadius: MOBILE_SHAPE.group.ios,
    controlRadius: 14,
    borderWidth: 1,
    preferMonospace: false,
    flatSurface: false,
  },
  cli: {
    cardRadius: 0,
    controlRadius: 0,
    borderWidth: 1,
    preferMonospace: true,
    flatSurface: true,
  },
  square: {
    cardRadius: 0,
    controlRadius: 0,
    borderWidth: 1,
    preferMonospace: false,
    flatSurface: true,
  },
  minimalist: {
    cardRadius: 14,
    controlRadius: 10,
    borderWidth: 0.5,
    preferMonospace: false,
    flatSurface: true,
  },
};

export function resolveMobileUiStyleTokens(
  uiStyle: UiStyle = DEFAULT_UI_STYLE,
): MobileUiStyleTokens {
  return MOBILE_UI_STYLE_TOKENS[uiStyle];
}
