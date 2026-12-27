import { DEFAULT_CLIENT_SETTINGS } from "@zerocode/contracts/settings";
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
import { __resetDiscordRpcStateForTests } from "../../state/discordRpc";
import { DiscordRpcSettings } from "./DiscordRpcSettings";
import { SettingsScopeProvider } from "./SettingsScopeContext";

const primary = vi.hoisted(() => ({ environment: null as unknown }));
vi.mock(import("../../state/environments"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    usePrimaryEnvironment: (() => primary.environment ?? actual.usePrimaryEnvironment()) as never,
  };
});

const CLIENT_SETTINGS_STORAGE_KEY = "zerocode:client-settings:v1";

function setup(primaryEnvironment: unknown = null) {
  primary.environment = primaryEnvironment;
  const previous = getClientSettings();
  const previousRawStorage = window.localStorage.getItem(CLIENT_SETTINGS_STORAGE_KEY);
  window.localStorage.removeItem(CLIENT_SETTINGS_STORAGE_KEY);
  __resetClientSettingsPersistenceForTests();
  __resetDiscordRpcStateForTests();
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);

  return {
    [Symbol.dispose]() {
      if (previousRawStorage === null) {
        window.localStorage.removeItem(CLIENT_SETTINGS_STORAGE_KEY);
      } else {
        window.localStorage.setItem(CLIENT_SETTINGS_STORAGE_KEY, previousRawStorage);
      }
      __resetClientSettingsPersistenceForTests();
      __resetDiscordRpcStateForTests();
      __setClientSettingsForTests(previous);
    },
  };
}

function renderDiscordRpcSettings() {
  return render(
    <SettingsScopeProvider search={{}} deviceOnly onChange={() => {}}>
      <DiscordRpcSettings />
    </SettingsScopeProvider>,
    { router: "/settings/discord-rpc" },
  );
}

describe("DiscordRpcSettings", () => {
  it("starts enabled in Stealth mode, toggles on/off, and validates custom Application ID overrides", async () => {
    using _cleanup = setup();
    await using screen = await renderDiscordRpcSettings();

    const enableSwitch = screen.getByRole("switch", { name: "Enable Discord Rich Presence" });
    await expect.element(enableSwitch).toHaveAttribute("aria-checked", "true");
    await expect
      .element(screen.getByText(/Using ZeroCode's built-in Discord app\. No setup required\./))
      .toBeVisible();
    await expect.element(screen.getByText("Discord not detected")).toBeVisible();

    const clientIdInput = screen.getByRole("textbox", { name: "Discord Application ID" });
    await userEvent.fill(clientIdInput, "abc");
    await expect.element(clientIdInput).toHaveAttribute("aria-invalid", "true");
    await expect.element(screen.getByText("Invalid Application ID")).toBeVisible();

    await userEvent.fill(clientIdInput, "123456789012345678");
    await expect.element(clientIdInput).not.toHaveAttribute("aria-invalid", "true");
    await expect.element(screen.getByText(/Using custom Discord Application ID\./)).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Use built-in app" }));
    await expect.element(clientIdInput).toHaveValue("");

    await userEvent.click(enableSwitch);

    await expect.element(enableSwitch).toHaveAttribute("aria-checked", "false");
    await expect.element(screen.getByText("Disabled")).toBeVisible();
    expect(getClientSettings().discordRpc.enabled).toBe(false);
    await vi.waitFor(() => expect(readBrowserClientSettings()?.discordRpc.enabled).toBe(false));

    await userEvent.click(enableSwitch);

    await expect.element(enableSwitch).toHaveAttribute("aria-checked", "true");
    expect(getClientSettings().discordRpc.enabled).toBe(true);
    await vi.waitFor(() => expect(readBrowserClientSettings()?.discordRpc.enabled).toBe(true));
  });

  it("points to the desktop app when that runs the server", async () => {
    using _cleanup = setup({
      environmentId: "desktop-server",
      connection: { phase: "connected" },
      serverConfig: { environment: { capabilities: { serverSelfUpdate: "desktop-managed" } } },
    });
    await using screen = await renderDiscordRpcSettings();

    await expect.element(screen.getByText("Set in the desktop app")).toBeVisible();
    await expect.element(screen.getByText(/This server runs in ZeroCode Desktop\./)).toBeVisible();
    const enableSwitch = screen.getByRole("switch", { name: "Enable Discord Rich Presence" });
    await expect.element(enableSwitch).toHaveAttribute("aria-checked", "false");
    await expect.element(enableSwitch).toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Reconnect" })).toBeDisabled();
  });

  it("switches privacy presets and transitions to Custom when toggling a granular switch", async () => {
    using _cleanup = setup();
    await using screen = await renderDiscordRpcSettings();

    // Switch preview to deterministic Working sample.
    await userEvent.click(screen.getByRole("tab", { name: "Working" }));

    const balancedRadio = screen.getByRole("radio", { name: /Balanced/ });
    const fullRadio = screen.getByRole("radio", { name: /Full/ });
    const stealthRadio = screen.getByRole("radio", { name: /Stealth/ });
    const customRadio = screen.getByRole("radio", { name: /Custom/ });

    // Default Stealth hides project, provider, model, and status.
    await expect.element(stealthRadio).toHaveAttribute("aria-checked", "true");
    await expect.element(screen.getByText("Coding with AI agents")).toBeVisible();
    await expect.element(screen.getByText("Using ZeroCode")).toBeVisible();

    // Balanced shows project + Super Project, hides branch & thread title.
    await userEvent.click(balancedRadio);
    await expect.element(balancedRadio).toHaveAttribute("aria-checked", "true");
    await expect.element(screen.getByText(/ZeroCode · Super Project \(3 repos\)/)).toBeVisible();
    await expect
      .element(screen.getByText(/Implement Discord Rich Presence/))
      .not.toBeInTheDocument();
    expect(getClientSettings().discordRpc.privacyPreset).toBe("balanced");

    // Full reveals thread title and Git branch in the preview immediately.
    await userEvent.click(fullRadio);
    await expect.element(fullRadio).toHaveAttribute("aria-checked", "true");
    await expect.element(screen.getByText(/Implement Discord Rich Presence/)).toBeVisible();
    await expect.element(screen.getByText(/on feat\/discord-rpc/)).toBeVisible();
    expect(getClientSettings().discordRpc.privacyPreset).toBe("full");

    // Switching back to Stealth hides everything again.
    await userEvent.click(stealthRadio);
    await expect.element(stealthRadio).toHaveAttribute("aria-checked", "true");
    await expect.element(screen.getByText("Coding with AI agents")).toBeVisible();
    await expect.element(screen.getByText("Using ZeroCode")).toBeVisible();
    expect(getClientSettings().discordRpc.privacyPreset).toBe("stealth");

    // Flipping a single granular switch transitions preset to Custom and updates preview.
    const showProjectSwitch = screen.getByRole("switch", { name: "Show project name" });
    await userEvent.click(showProjectSwitch);

    await expect.element(customRadio).toHaveAttribute("aria-checked", "true");
    await expect.element(screen.getByText("Working on ZeroCode")).toBeVisible();
    expect(getClientSettings().discordRpc.privacyPreset).toBe("custom");
    expect(getClientSettings().discordRpc.showProjectName).toBe(true);
  });

  it("adds a hidden project glob pattern and masks matching projects in the preview", async () => {
    using _cleanup = setup();
    await using screen = await renderDiscordRpcSettings();

    await userEvent.click(screen.getByRole("radio", { name: /Balanced/ }));
    await userEvent.click(screen.getByRole("tab", { name: "Private project" }));
    // Before adding a rule, the sample private project name is exposed.
    await expect.element(screen.getByText(/client-acme/)).toBeVisible();

    const patternInput = screen.getByRole("textbox", { name: "Add hidden project pattern" });
    await userEvent.type(patternInput, "client-*");
    await userEvent.click(screen.getByRole("button", { name: "Add" }));

    expect(getClientSettings().discordRpc.hiddenProjectNames).toEqual(["client-*"]);
    await expect.element(screen.getByText("client-*")).toBeVisible();
    await expect.element(screen.getByText("Masked by private project rule")).toBeVisible();
    await expect.element(screen.getByText("Working on Private project")).toBeVisible();
    await expect.element(screen.getByText(/client-acme/)).not.toBeInTheDocument();
  });

  it("supports custom Details/State templates and validates HTTPS profile button URLs", async () => {
    using _cleanup = setup();
    await using screen = await renderDiscordRpcSettings();

    await userEvent.click(screen.getByRole("radio", { name: /Balanced/ }));
    await userEvent.click(screen.getByRole("tab", { name: "Working" }));

    // Switch Details line to Custom template.
    await userEvent.click(screen.getByRole("combobox", { name: "Details line" }));
    await userEvent.click(screen.getByRole("option", { name: "Custom template" }));

    const detailsInput = screen.getByRole("textbox", { name: "Custom details template" });
    await userEvent.fill(detailsInput, "Shipping");
    await userEvent.click(screen.getByRole("button", { name: "Insert {project}" }));
    await expect.element(screen.getByText("Shipping ZeroCode")).toBeVisible();

    // Switch State line to Custom template.
    await userEvent.click(screen.getByRole("combobox", { name: "State line" }));
    await userEvent.click(screen.getByRole("option", { name: "Custom template" }));

    const stateInput = screen.getByRole("textbox", { name: "Custom state template" });
    await userEvent.fill(stateInput, "Powered by {provider}");
    await expect.element(screen.getByText("Powered by Claude Code")).toBeVisible();

    // Enable Profile buttons and verify HTTPS validation feedback.
    await userEvent.click(screen.getByRole("switch", { name: "Show profile buttons" }));

    const button1Url = screen.getByRole("textbox", { name: "Button 1 URL" });
    await userEvent.fill(button1Url, "http://insecure.example.com");

    await expect.element(button1Url).toHaveAttribute("aria-invalid", "true");
    await expect
      .element(screen.getByText("Button 1 URL must be a valid https:// address."))
      .toBeVisible();

    await userEvent.fill(button1Url, "https://zerocode.dev");
    await expect.element(button1Url).not.toHaveAttribute("aria-invalid", "true");
    await expect.element(screen.getByText("Get ZeroCode")).toBeVisible();
  });
});
