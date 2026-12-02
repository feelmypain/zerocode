import { describe, expect, it } from "vite-plus/test";

import { MOBILE_SHAPE, resolveMobileUiStyleTokens } from "./designTokens";

describe("resolveMobileUiStyleTokens", () => {
  it.each([
    {
      style: "default" as const,
      expected: {
        cardRadius: MOBILE_SHAPE.group.ios,
        controlRadius: 14,
        borderWidth: 1,
        preferMonospace: false,
        flatSurface: false,
      },
    },
    {
      style: "cli" as const,
      expected: {
        cardRadius: 0,
        controlRadius: 0,
        borderWidth: 1,
        preferMonospace: true,
        flatSurface: true,
      },
    },
    {
      style: "square" as const,
      expected: {
        cardRadius: 0,
        controlRadius: 0,
        borderWidth: 1,
        preferMonospace: false,
        flatSurface: true,
      },
    },
    {
      style: "minimalist" as const,
      expected: {
        cardRadius: 14,
        controlRadius: 10,
        borderWidth: 0.5,
        preferMonospace: false,
        flatSurface: true,
      },
    },
  ])("returns structural tokens for $style", ({ style, expected }) => {
    expect(resolveMobileUiStyleTokens(style)).toEqual(expected);
  });

  it("defaults to the default style tokens when omitted", () => {
    expect(resolveMobileUiStyleTokens()).toEqual(resolveMobileUiStyleTokens("default"));
  });
});
