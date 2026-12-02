import { describe, expect, it } from "vite-plus/test";

import { DEFAULT_MOBILE_THEME_ID, getMobileThemeVariables } from "./mobileTheme";
import {
  MOBILE_DEFAULT_FONT_VARIABLES,
  MOBILE_DEFAULT_RADIUS_VARIABLES,
  resolveUiStylePreviewVariables,
  resolveUiStyleScopedVariables,
  resolveUiStyleThemeVariables,
} from "./uiStyleVariables";

const lightBase = getMobileThemeVariables(DEFAULT_MOBILE_THEME_ID, "light");
const darkBase = getMobileThemeVariables(DEFAULT_MOBILE_THEME_ID, "dark");

describe("resolveUiStyleScopedVariables", () => {
  it("returns baseVariables unchanged by reference for default style", () => {
    expect(resolveUiStyleScopedVariables(lightBase, "default", "light", "ios")).toBe(lightBase);
    expect(resolveUiStyleScopedVariables(darkBase, "default", "dark", "android")).toBe(darkBase);
    expect(resolveUiStyleThemeVariables(lightBase, "default", "light")).toBe(lightBase);
  });

  it("applies monospace fonts, zero numeric radii, strong borders, and opaque surfaces for cli", () => {
    const iosVars = resolveUiStyleScopedVariables(lightBase, "cli", "light", "ios");
    const androidVars = resolveUiStyleScopedVariables(darkBase, "cli", "dark", "android");

    expect(iosVars["--font-sans"]).toBe("ui-monospace");
    expect(iosVars["--font-medium"]).toBe("ui-monospace");
    expect(iosVars["--font-bold"]).toBe("ui-monospace");
    expect(androidVars["--font-sans"]).toBe("monospace");
    expect(androidVars["--font-medium"]).toBe("monospace");
    expect(androidVars["--font-bold"]).toBe("monospace");

    for (const key of Object.keys(MOBILE_DEFAULT_RADIUS_VARIABLES)) {
      expect(iosVars[key]).toBe(0);
      expect(androidVars[key]).toBe(0);
    }

    expect(iosVars["--color-border"]).not.toBe(lightBase["--color-border"]);
    expect(iosVars["--color-drawer-border"]).toBe(iosVars["--color-border"]);
    expect(iosVars["--color-composer-surface"]).toBe(lightBase["--color-card"]);
    expect(androidVars["--color-composer-surface"]).toBe(darkBase["--color-screen"]);
    expect(String(iosVars["--color-glass-surface"])).toMatch(/^#[\da-f]{6}$/);
    expect(String(iosVars["--color-glass-fallback"])).toMatch(/^#[\da-f]{6}$/);
  });

  it("applies zero numeric radii while preserving proportional fonts for square", () => {
    const vars = resolveUiStyleScopedVariables(lightBase, "square", "light", "ios");

    expect(vars["--font-sans"]).toBeUndefined();
    expect(vars["--font-medium"]).toBeUndefined();
    expect(vars["--font-bold"]).toBeUndefined();

    for (const key of Object.keys(MOBILE_DEFAULT_RADIUS_VARIABLES)) {
      expect(vars[key]).toBe(0);
    }

    expect(vars["--color-drawer-border"]).toBe(vars["--color-border"]);
    expect(String(vars["--color-composer-surface"])).toMatch(/^#[\da-f]{6}$/);
    expect(String(vars["--color-glass-surface"])).toMatch(/^#[\da-f]{6}$/);
    expect(String(vars["--color-glass-fallback"])).toMatch(/^#[\da-f]{6}$/);
  });

  it("applies tighter numeric radii and unified quiet canvas for minimalist", () => {
    const vars = resolveUiStyleScopedVariables(lightBase, "minimalist", "light", "ios");

    expect(vars["--font-sans"]).toBeUndefined();
    expect(vars["--radius-md"]).toBe(6);
    expect(vars["--radius-lg"]).toBe(8);
    expect(vars["--radius-xl"]).toBe(10);
    expect(vars["--radius-2xl"]).toBe(12);
    expect(vars["--radius-3xl"]).toBe(14);
    expect(vars["--radius-4xl"]).toBe(16);

    expect(vars["--color-drawer"]).toBe(lightBase["--color-screen"]);
    expect(vars["--color-drawer-border"]).toBe("transparent");
    expect(vars["--color-header"]).toBe(lightBase["--color-screen"]);
    expect(vars["--color-header-border"]).toBe("transparent");
    expect(vars["--color-composer-surface"]).toBe(lightBase["--color-screen"]);
    expect(vars["--color-glass-surface"]).toBe(lightBase["--color-screen"]);
    expect(vars["--color-glass-fallback"]).toBe(lightBase["--color-screen"]);
  });

  it("isolates preview scopes by resetting default fonts and radii for non-cli previews", () => {
    const defaultPreview = resolveUiStylePreviewVariables(lightBase, "default", "light", "ios");
    const squarePreview = resolveUiStylePreviewVariables(lightBase, "square", "light", "ios");
    const cliPreview = resolveUiStylePreviewVariables(lightBase, "cli", "light", "ios");

    expect(defaultPreview["--font-sans"]).toBe(MOBILE_DEFAULT_FONT_VARIABLES["--font-sans"]);
    expect(defaultPreview["--radius-2xl"]).toBe(MOBILE_DEFAULT_RADIUS_VARIABLES["--radius-2xl"]);
    expect(squarePreview["--font-sans"]).toBe(MOBILE_DEFAULT_FONT_VARIABLES["--font-sans"]);
    expect(squarePreview["--radius-2xl"]).toBe(0);
    expect(cliPreview["--font-sans"]).toBe("ui-monospace");
    expect(cliPreview["--radius-2xl"]).toBe(0);
  });
});
