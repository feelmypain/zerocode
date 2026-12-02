import { DEFAULT_CLIENT_SETTINGS, type UiStyle } from "@zerocode/contracts/settings";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { readBrowserClientSettings } from "../../clientPersistenceStorage";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
  getClientSettings,
} from "../../hooks/useSettings";
import { SettingsScopeProvider } from "./SettingsScopeContext";
import { UiStyleSettings } from "./UiStyleSettings";

const CLIENT_SETTINGS_STORAGE_KEY = "zerocode:client-settings:v1";

function setup() {
  const previous = getClientSettings();
  const previousRawStorage = window.localStorage.getItem(CLIENT_SETTINGS_STORAGE_KEY);
  window.localStorage.removeItem(CLIENT_SETTINGS_STORAGE_KEY);
  __resetClientSettingsPersistenceForTests();
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);

  return {
    [Symbol.dispose]() {
      if (previousRawStorage === null) {
        window.localStorage.removeItem(CLIENT_SETTINGS_STORAGE_KEY);
      } else {
        window.localStorage.setItem(CLIENT_SETTINGS_STORAGE_KEY, previousRawStorage);
      }
      __resetClientSettingsPersistenceForTests();
      __setClientSettingsForTests(previous);
    },
  };
}

function renderUiStyleSettings() {
  return render(
    <SettingsScopeProvider search={{}} onChange={() => {}}>
      <UiStyleSettings />
    </SettingsScopeProvider>,
  );
}

describe("UiStyleSettings", () => {
  it("renders all four interface styles with Default initially selected", async () => {
    using _cleanup = setup();
    await using screen = await renderUiStyleSettings();

    await expect.element(screen.getByRole("radiogroup", { name: "Interface style" })).toBeVisible();

    const defaultOption = screen.getByRole("radio", { name: "Default" });
    const cliOption = screen.getByRole("radio", { name: "CLI" });
    const squareOption = screen.getByRole("radio", { name: "Square" });
    const minimalistOption = screen.getByRole("radio", { name: "Minimalist" });

    await expect.element(defaultOption).toHaveAttribute("aria-checked", "true");
    await expect.element(cliOption).toHaveAttribute("aria-checked", "false");
    await expect.element(squareOption).toHaveAttribute("aria-checked", "false");
    await expect.element(minimalistOption).toHaveAttribute("aria-checked", "false");
    await expect
      .element(screen.getByRole("button", { name: "Reset interface style to default" }))
      .not.toBeInTheDocument();
  });

  it("switches styles, persists to client settings and localStorage, and resets back to default", async () => {
    using _cleanup = setup();
    await using screen = await renderUiStyleSettings();

    const cases: ReadonlyArray<readonly [UiStyle, string]> = [
      ["cli", "CLI"],
      ["square", "Square"],
      ["minimalist", "Minimalist"],
    ];

    for (const [style, label] of cases) {
      const target = screen.getByRole("radio", { name: label });
      await userEvent.click(target);

      await expect.element(target).toHaveAttribute("aria-checked", "true");
      await expect
        .element(screen.getByRole("radio", { name: "Default" }))
        .toHaveAttribute("aria-checked", "false");
      await expect
        .element(screen.getByRole("button", { name: "Reset interface style to default" }))
        .toBeVisible();

      expect(getClientSettings().uiStyle).toBe(style);
      await vi.waitFor(() => expect(readBrowserClientSettings()?.uiStyle).toBe(style));
    }

    const resetButton = screen.getByRole("button", { name: "Reset interface style to default" });
    await userEvent.click(resetButton);

    await expect
      .element(screen.getByRole("radio", { name: "Default" }))
      .toHaveAttribute("aria-checked", "true");
    await expect
      .element(screen.getByRole("radio", { name: "Minimalist" }))
      .toHaveAttribute("aria-checked", "false");
    await expect.element(resetButton).not.toBeInTheDocument();

    expect(getClientSettings().uiStyle).toBe("default");
    await vi.waitFor(() => expect(readBrowserClientSettings()?.uiStyle).toBe("default"));
  });
});
