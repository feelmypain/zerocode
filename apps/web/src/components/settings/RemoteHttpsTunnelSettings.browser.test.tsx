import {
  DEFAULT_SERVER_QUICK_TUNNEL_STATE,
  type HttpsTunnelProvider,
  type ServerQuickTunnelState,
} from "@zerocode/contracts";
import { createAdvertisedEndpoint } from "@zerocode/shared/advertisedEndpoint";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { RemoteHttpsTunnelSettings } from "./RemoteHttpsTunnelSettings";

const tailscaleDetectedEndpoint = createAdvertisedEndpoint({
  id: "tailscale-magicdns:https://mac.tail123.ts.net/",
  label: "Tailscale HTTPS",
  provider: { id: "tailscale", label: "Tailscale", kind: "private-network", isAddon: true },
  httpBaseUrl: "https://mac.tail123.ts.net/",
  reachability: "private-network",
  hostedHttpsCompatibility: "compatible",
  source: "desktop-addon",
  status: "unavailable",
});

const tailscaleActiveEndpoint = {
  ...tailscaleDetectedEndpoint,
  status: "available" as const,
};

function InteractiveQuickTunnelHarness() {
  const [activeProvider, setActiveProvider] = useState<HttpsTunnelProvider>("none");
  const [quickTunnel, setQuickTunnel] = useState<ServerQuickTunnelState>(
    DEFAULT_SERVER_QUICK_TUNNEL_STATE,
  );

  const handleSelectProvider = (next: HttpsTunnelProvider) => {
    setActiveProvider(next);
    if (next === "cloudflare") {
      setQuickTunnel({
        enabled: true,
        status: "running",
        url: "https://amber-fox.trycloudflare.com/",
        error: null,
      });
    } else {
      setQuickTunnel(DEFAULT_SERVER_QUICK_TUNNEL_STATE);
    }
  };

  return (
    <RemoteHttpsTunnelSettings
      activeProvider={activeProvider}
      showTailscaleOption={false}
      tailscaleEndpoint={null}
      tailscaleUnavailableHint="Start Tailscale to set up HTTPS access through MagicDNS."
      isUpdatingTailscale={false}
      canManageQuickTunnel={true}
      quickTunnel={quickTunnel}
      isUpdatingQuickTunnel={false}
      onSelectProvider={handleSelectProvider}
    />
  );
}

describe("RemoteHttpsTunnelSettings", () => {
  it("switches Off -> Cloudflare Quick Tunnel -> Off and renders the live URL and badges", async () => {
    await using screen = await render(<InteractiveQuickTunnelHarness />);

    await expect
      .element(screen.getByRole("radiogroup", { name: "Direct HTTPS tunnel" }))
      .toBeVisible();

    const offRadio = screen.getByRole("radio", { name: "Off" });
    const cloudflareRadio = screen.getByRole("radio", { name: "Cloudflare Quick Tunnel" });
    await expect.element(offRadio).toHaveAttribute("aria-checked", "true");
    await expect.element(cloudflareRadio).toHaveAttribute("aria-checked", "false");
    expect(screen.getByRole("radio", { name: "Tailscale HTTPS" }).query()).toBeNull();

    await userEvent.click(cloudflareRadio);

    await expect.element(cloudflareRadio).toHaveAttribute("aria-checked", "true");
    await expect.element(offRadio).toHaveAttribute("aria-checked", "false");
    await expect.element(screen.getByText("Active")).toBeVisible();
    await expect.element(screen.getByText("https://amber-fox.trycloudflare.com/")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Copy URL" })).toBeVisible();
    await expect
      .element(screen.getByText(/ZeroCode pairing and session auth still protect access\./))
      .toBeVisible();

    await userEvent.click(offRadio);

    await expect.element(offRadio).toHaveAttribute("aria-checked", "true");
    await expect.element(cloudflareRadio).toHaveAttribute("aria-checked", "false");
    expect(screen.getByText("https://amber-fox.trycloudflare.com/").query()).toBeNull();
  });

  it("shows starting and error states with Retry for Cloudflare Quick Tunnel", async () => {
    const onRetryQuickTunnel = vi.fn();
    await using startingScreen = await render(
      <RemoteHttpsTunnelSettings
        activeProvider="cloudflare"
        showTailscaleOption={true}
        tailscaleEndpoint={null}
        tailscaleUnavailableHint="Start Tailscale to set up HTTPS access through MagicDNS."
        isUpdatingTailscale={false}
        canManageQuickTunnel={true}
        quickTunnel={{ enabled: true, status: "starting", url: null, error: null }}
        isUpdatingQuickTunnel={false}
        onSelectProvider={() => {}}
      />,
    );

    await expect.element(startingScreen.getByText("Starting…")).toBeVisible();
    await expect
      .element(startingScreen.getByText("Opening a temporary try.cloudflare.com tunnel…"))
      .toBeVisible();

    await using errorScreen = await render(
      <RemoteHttpsTunnelSettings
        activeProvider="cloudflare"
        showTailscaleOption={true}
        tailscaleEndpoint={null}
        tailscaleUnavailableHint="Start Tailscale to set up HTTPS access through MagicDNS."
        isUpdatingTailscale={false}
        canManageQuickTunnel={true}
        quickTunnel={{
          enabled: true,
          status: "error",
          url: null,
          error: "cloudflared failed to connect",
        }}
        isUpdatingQuickTunnel={false}
        onSelectProvider={() => {}}
        onRetryQuickTunnel={onRetryQuickTunnel}
      />,
    );

    await expect.element(errorScreen.getByText("Error")).toBeVisible();
    await expect.element(errorScreen.getByText("cloudflared failed to connect")).toBeVisible();
    await userEvent.click(errorScreen.getByRole("button", { name: "Retry" }));
    expect(onRetryQuickTunnel).toHaveBeenCalledTimes(1);
  });

  it("shows Tailscale unavailable hint while keeping Cloudflare Quick Tunnel selectable, and opens Tailscale setup/port actions when available", async () => {
    const onSelectWhenUnavailable = vi.fn();
    await using unavailableScreen = await render(
      <RemoteHttpsTunnelSettings
        activeProvider="none"
        showTailscaleOption={true}
        tailscaleEndpoint={null}
        tailscaleUnavailableHint="Start Tailscale to set up HTTPS access through MagicDNS."
        isUpdatingTailscale={false}
        canManageQuickTunnel={true}
        quickTunnel={DEFAULT_SERVER_QUICK_TUNNEL_STATE}
        isUpdatingQuickTunnel={false}
        onSelectProvider={onSelectWhenUnavailable}
      />,
    );

    const tailscaleUnavailableRadio = unavailableScreen.getByRole("radio", {
      name: "Tailscale HTTPS",
    });
    const cloudflareRadio = unavailableScreen.getByRole("radio", {
      name: "Cloudflare Quick Tunnel",
    });
    await expect.element(tailscaleUnavailableRadio).toBeDisabled();
    await expect
      .element(
        unavailableScreen.getByText("Start Tailscale to set up HTTPS access through MagicDNS."),
      )
      .toBeVisible();
    await expect.element(cloudflareRadio).toBeEnabled();

    await userEvent.click(cloudflareRadio);
    expect(onSelectWhenUnavailable).toHaveBeenCalledWith("cloudflare");

    const onSelectTailscale = vi.fn();
    await using detectedScreen = await render(
      <RemoteHttpsTunnelSettings
        activeProvider="none"
        showTailscaleOption={true}
        tailscaleEndpoint={tailscaleDetectedEndpoint}
        tailscaleUnavailableHint="Start Tailscale to set up HTTPS access through MagicDNS."
        isUpdatingTailscale={false}
        canManageQuickTunnel={true}
        quickTunnel={DEFAULT_SERVER_QUICK_TUNNEL_STATE}
        isUpdatingQuickTunnel={false}
        onSelectProvider={onSelectTailscale}
      />,
    );

    await userEvent.click(detectedScreen.getByRole("radio", { name: "Tailscale HTTPS" }));
    expect(onSelectTailscale).toHaveBeenCalledWith("tailscale");

    const onConfigureTailscalePort = vi.fn();
    const onDisableTailscale = vi.fn();
    await using activeTailscaleScreen = await render(
      <RemoteHttpsTunnelSettings
        activeProvider="tailscale"
        showTailscaleOption={true}
        tailscaleEndpoint={tailscaleActiveEndpoint}
        tailscaleUnavailableHint="Start Tailscale to set up HTTPS access through MagicDNS."
        isUpdatingTailscale={false}
        canManageQuickTunnel={true}
        quickTunnel={DEFAULT_SERVER_QUICK_TUNNEL_STATE}
        isUpdatingQuickTunnel={false}
        onSelectProvider={onDisableTailscale}
        onConfigureTailscalePort={onConfigureTailscalePort}
      />,
    );

    await expect
      .element(activeTailscaleScreen.getByText("https://mac.tail123.ts.net/"))
      .toBeVisible();
    await userEvent.click(activeTailscaleScreen.getByRole("button", { name: "Change port" }));
    expect(onConfigureTailscalePort).toHaveBeenCalledTimes(1);

    await userEvent.click(activeTailscaleScreen.getByRole("button", { name: "Disable" }));
    expect(onDisableTailscale).toHaveBeenCalledWith("none");
  });

  it("blocks enabling tunnels under a managed policy while still allowing switching back to Off", async () => {
    const denial = "Remote clients are disabled by Example Corp.";
    const onSelectWhenOff = vi.fn();

    await using lockedOffScreen = await render(
      <RemoteHttpsTunnelSettings
        activeProvider="none"
        showTailscaleOption={true}
        tailscaleEndpoint={tailscaleDetectedEndpoint}
        tailscaleUnavailableHint="Start Tailscale to set up HTTPS access through MagicDNS."
        isUpdatingTailscale={false}
        canManageQuickTunnel={true}
        quickTunnel={DEFAULT_SERVER_QUICK_TUNNEL_STATE}
        isUpdatingQuickTunnel={false}
        remoteClientsDenial={denial}
        onSelectProvider={onSelectWhenOff}
      />,
    );

    await expect.element(lockedOffScreen.getByText(denial)).toBeVisible();
    await expect
      .element(lockedOffScreen.getByRole("radio", { name: "Tailscale HTTPS" }))
      .toBeDisabled();
    await expect
      .element(lockedOffScreen.getByRole("radio", { name: "Cloudflare Quick Tunnel" }))
      .toBeDisabled();
    await expect.element(lockedOffScreen.getByRole("radio", { name: "Off" })).toBeEnabled();

    const onSelectWhenActive = vi.fn();
    await using lockedActiveScreen = await render(
      <RemoteHttpsTunnelSettings
        activeProvider="cloudflare"
        showTailscaleOption={true}
        tailscaleEndpoint={tailscaleDetectedEndpoint}
        tailscaleUnavailableHint="Start Tailscale to set up HTTPS access through MagicDNS."
        isUpdatingTailscale={false}
        canManageQuickTunnel={true}
        quickTunnel={{
          enabled: true,
          status: "error",
          url: null,
          error: "cloudflared failed",
        }}
        isUpdatingQuickTunnel={false}
        remoteClientsDenial={denial}
        onSelectProvider={onSelectWhenActive}
        onRetryQuickTunnel={() => {}}
      />,
    );

    await expect
      .element(lockedActiveScreen.getByRole("radio", { name: "Tailscale HTTPS" }))
      .toBeDisabled();
    await expect.element(lockedActiveScreen.getByRole("button", { name: "Retry" })).toBeDisabled();
    const offRadio = lockedActiveScreen.getByRole("radio", { name: "Off" });
    await expect.element(offRadio).toBeEnabled();

    await userEvent.click(offRadio);
    expect(onSelectWhenActive).toHaveBeenCalledWith("none");
  });
});
