import {
  DEFAULT_SERVER_QUICK_TUNNEL_STATE,
  type DesktopWslState,
  EnvironmentId,
  type ServerQuickTunnelState,
} from "@zerocode/contracts";
import { createAdvertisedEndpoint } from "@zerocode/shared/advertisedEndpoint";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  applyWslEnableSelection,
  buildQuickTunnelAdvertisedEndpoint,
  endpointDefaultPreferenceKey,
  isCloudflareQuickTunnelEndpoint,
  isQrShareableEndpoint,
  isServerNetworkAccessible,
  mergeAdvertisedEndpointsWithQuickTunnel,
  parseManualDesktopSshTarget,
  resolveAccessEnvironmentId,
  resolveActiveHttpsTunnelProvider,
  resolveCurrentOriginPairingUrl,
  resolveTailscaleServeBaseUrl,
  selectPairingEndpoint,
  selectQrEndpointOption,
  togglePairingScopeSelection,
} from "./ConnectionsSettings.logic";

describe("togglePairingScopeSelection", () => {
  it.each([
    {
      label: "adds terminal:read when terminal:operate is selected",
      current: ["orchestration:read"],
      scope: "terminal:operate",
      checked: true,
      expected: ["orchestration:read", "terminal:operate", "terminal:read"],
    },
    {
      label: "drops terminal:operate when terminal:read is cleared",
      current: ["terminal:read", "terminal:operate", "relay:read"],
      scope: "terminal:read",
      checked: false,
      expected: ["relay:read"],
    },
    {
      label: "keeps terminal:read when terminal:operate is cleared",
      current: ["terminal:read", "terminal:operate"],
      scope: "terminal:operate",
      checked: false,
      expected: ["terminal:read"],
    },
    {
      label: "toggles unrelated scopes on their own",
      current: ["terminal:read"],
      scope: "filesystem:read",
      checked: true,
      expected: ["terminal:read", "filesystem:read"],
    },
  ] as const)("$label", ({ current, scope, checked, expected }) => {
    expect(togglePairingScopeSelection(current, scope, checked)).toEqual(expected);
  });
});

describe("parseManualDesktopSshTarget", () => {
  it.each(["22.5", "1e3", "2222garbage"])("rejects explicit port %j", (port) => {
    expect(() => parseManualDesktopSshTarget({ host: "devbox", username: "", port })).toThrow(
      "SSH port must be between 1 and 65535.",
    );
  });

  it.each([
    ["ssh://dev@devbox:2222", { hostname: "devbox", username: "dev", port: 2222 }],
    ["ssh://dev%40corp@devbox/", { hostname: "devbox", username: "dev@corp", port: null }],
    ["SSH://[::1]:22", { hostname: "::1", username: null, port: 22 }],
    ["dev%40corp@devbox", { hostname: "devbox", username: "dev%40corp", port: null }],
  ])("reads the address %s", (host, expected) => {
    expect(parseManualDesktopSshTarget({ host, username: "", port: "" })).toMatchObject(expected);
  });
});

describe("resolveCurrentOriginPairingUrl", () => {
  it.each([
    ["zerocode://app/settings/connections", null],
    ["http://127.0.0.1:3774/settings", null],
    ["http://localhost:5173/", null],
    ["https://host.example.ts.net/settings", "https://host.example.ts.net/pair#token=abc"],
    ["http://192.168.1.20:3773/", "http://192.168.1.20:3773/pair#token=abc"],
  ])("from %s", (href, expected) => {
    expect(resolveCurrentOriginPairingUrl("abc", href)).toBe(expected);
  });
});

describe("resolveTailscaleServeBaseUrl", () => {
  it.each([
    ["https://host.tail.ts.net:441/", 443, "https://host.tail.ts.net"],
    ["https://host.tail.ts.net:441/", 444, "https://host.tail.ts.net:444"],
  ] as const)("previews %s on port %i", (httpBaseUrl, port, expected) => {
    expect(resolveTailscaleServeBaseUrl({ httpBaseUrl }, port, true)).toBe(expected);
  });

  it("returns null without a pending endpoint", () => {
    expect(resolveTailscaleServeBaseUrl(null, 443, true)).toBeNull();
  });

  it.each([
    ["https://host.tail.ts.net:441/", 0, false],
    ["not a URL", 443, true],
  ] as const)("preserves %s when port %i cannot be previewed", (httpBaseUrl, port, isPortValid) => {
    expect(resolveTailscaleServeBaseUrl({ httpBaseUrl }, port, isPortValid)).toBe(httpBaseUrl);
  });
});

const baseWslState: DesktopWslState = {
  enabled: false,
  distro: null,
  available: true,
  wslOnly: true,
  distros: [],
  preflightError: null,
};

describe("applyWslEnableSelection", () => {
  it("clears WSL-only and updates the distro before enabling both backends", async () => {
    const calls: Array<string> = [];
    let persistedWslOnly = true;
    let persistedDistro: string | null = "Ubuntu";
    const setWslDistro = vi.fn(async (distro: string | null) => {
      calls.push(`setWslDistro:${distro ?? "default"}`);
      persistedDistro = distro;
      return { ...baseWslState, distro, wslOnly: persistedWslOnly };
    });
    const setWslBackendEnabled = vi.fn(async (enabled: boolean) => {
      calls.push(`setWslBackendEnabled:${enabled}`);
      return {
        ...baseWslState,
        enabled,
        distro: persistedDistro,
        wslOnly: persistedWslOnly,
      };
    });
    const setWslOnly = vi.fn(async (enabled: boolean) => {
      calls.push(`setWslOnly:${enabled}`);
      persistedWslOnly = enabled;
      return { ...baseWslState, distro: persistedDistro, wslOnly: enabled };
    });

    const state = await applyWslEnableSelection({
      bridge: { setWslDistro, setWslBackendEnabled, setWslOnly },
      mode: "both",
      nextDistro: "Debian",
      persistedDistro: "Ubuntu",
    });

    expect(calls).toEqual(["setWslOnly:false", "setWslDistro:Debian", "setWslBackendEnabled:true"]);
    expect(state).toMatchObject({ enabled: true, distro: "Debian", wslOnly: false });
  });
});

describe("selectQrEndpointOption", () => {
  const options = [
    {
      id: "desktop-loopback:4780",
      preferenceKey: "desktop-core:loopback:http",
      qrShareable: false,
    },
    {
      id: "tailscale-ip:http://100.84.12.7:4780",
      preferenceKey: "tailscale:ip:http",
      qrShareable: true,
    },
    {
      id: "tailscale-ip:http://100.84.12.8:4780",
      preferenceKey: "tailscale:ip:http",
      qrShareable: true,
    },
    {
      id: "desktop-lan:http://192.168.1.42:4780",
      preferenceKey: "desktop-core:lan:http",
      qrShareable: true,
    },
  ];

  it("resolves an explicit selection by unique endpoint id, not the shared preference key", () => {
    expect(selectQrEndpointOption(options, "tailscale-ip:http://100.84.12.8:4780", null)?.id).toBe(
      "tailscale-ip:http://100.84.12.8:4780",
    );
  });

  it("skips non-QR-shareable options in the fallback so the panel never opens on loopback", () => {
    expect(selectQrEndpointOption(options, "tailscale-ip:gone", "nope")?.id).toBe(
      "tailscale-ip:http://100.84.12.7:4780",
    );
  });
});

describe("resolveAccessEnvironmentId", () => {
  const primary = EnvironmentId.make("primary");
  const service = EnvironmentId.make("service");
  const laptop = EnvironmentId.make("laptop");
  it.each([
    {
      label: "defaults to the primary environment",
      primaryEnvironmentId: primary,
      environments: [
        { environmentId: primary, connected: true },
        { environmentId: service, connected: true },
      ],
      selected: null,
      expected: primary,
    },
    {
      label: "falls back to a connected saved environment without a primary",
      primaryEnvironmentId: null,
      environments: [
        { environmentId: laptop, connected: false },
        { environmentId: service, connected: true },
      ],
      selected: null,
      expected: service,
    },
    {
      label: "keeps an explicit choice",
      primaryEnvironmentId: primary,
      environments: [
        { environmentId: primary, connected: true },
        { environmentId: laptop, connected: false },
      ],
      selected: laptop,
      expected: laptop,
    },
    {
      label: "drops a choice that is no longer listed",
      primaryEnvironmentId: null,
      environments: [{ environmentId: service, connected: true }],
      selected: laptop,
      expected: service,
    },
    {
      label: "has nothing to show without environments",
      primaryEnvironmentId: null,
      environments: [],
      selected: null,
      expected: null,
    },
  ])("$label", ({ primaryEnvironmentId, environments, selected, expected }) => {
    expect(resolveAccessEnvironmentId({ primaryEnvironmentId, environments, selected })).toBe(
      expected,
    );
  });
});

describe("isServerNetworkAccessible", () => {
  const served = [{ kind: "tailnet", httpBaseUrl: "https://host.example.ts.net:8443/" }] as const;
  const quickTunnel = [
    { kind: "quick-tunnel", httpBaseUrl: "https://amber-fox.trycloudflare.com/" },
  ] as const;
  it.each([
    { authPolicy: "remote-reachable", directEndpoints: undefined, expected: true },
    { authPolicy: "loopback-browser", directEndpoints: undefined, expected: false },
    { authPolicy: "loopback-browser", directEndpoints: [], expected: false },
    { authPolicy: "loopback-browser", directEndpoints: served, expected: true },
    { authPolicy: "loopback-browser", directEndpoints: quickTunnel, expected: true },
    { authPolicy: null, directEndpoints: served, expected: false },
    { authPolicy: null, directEndpoints: quickTunnel, expected: false },
  ] as const)("$authPolicy with $directEndpoints.length endpoints", (row) => {
    expect(isServerNetworkAccessible(row)).toBe(row.expected);
  });
});

describe("Cloudflare Quick Tunnel endpoint helpers", () => {
  const lanEndpoint = createAdvertisedEndpoint({
    id: "desktop-lan:http://192.168.1.42:3773/",
    label: "Local network",
    provider: { id: "desktop-core", label: "Desktop", kind: "core", isAddon: false },
    httpBaseUrl: "http://192.168.1.42:3773/",
    reachability: "lan",
    source: "desktop-core",
  });

  const tailscaleEndpoint = createAdvertisedEndpoint({
    id: "tailscale-magicdns:https://mac.tail123.ts.net/",
    label: "Tailscale HTTPS",
    provider: { id: "tailscale", label: "Tailscale", kind: "private-network", isAddon: true },
    httpBaseUrl: "https://mac.tail123.ts.net/",
    reachability: "private-network",
    hostedHttpsCompatibility: "compatible",
    source: "desktop-addon",
  });

  it("builds a normalized hosted-HTTPS-compatible AdvertisedEndpoint", () => {
    const endpoint = buildQuickTunnelAdvertisedEndpoint("https://amber-fox.trycloudflare.com");
    expect(endpoint).toEqual({
      id: "cloudflare-quick-tunnel:https://amber-fox.trycloudflare.com/",
      label: "Cloudflare Quick Tunnel",
      provider: {
        id: "cloudflare-quick-tunnel",
        label: "Cloudflare Quick Tunnel",
        kind: "tunnel",
        isAddon: true,
      },
      httpBaseUrl: "https://amber-fox.trycloudflare.com/",
      wsBaseUrl: "wss://amber-fox.trycloudflare.com/",
      reachability: "public",
      compatibility: {
        hostedHttpsApp: "compatible",
        desktopApp: "compatible",
      },
      source: "server",
      status: "available",
    });
    expect(isCloudflareQuickTunnelEndpoint(endpoint)).toBe(true);
    expect(isQrShareableEndpoint(endpoint)).toBe(true);
    expect(endpointDefaultPreferenceKey(endpoint)).toBe("cloudflare-quick-tunnel:public:https");
    expect(selectPairingEndpoint([endpoint])).toEqual(endpoint);
  });

  it("recognizes quick tunnel endpoints by id prefix or provider id only", () => {
    const byProviderOnly = createAdvertisedEndpoint({
      id: "custom-tunnel-id",
      label: "Cloudflare Quick Tunnel",
      provider: {
        id: "cloudflare-quick-tunnel",
        label: "Cloudflare Quick Tunnel",
        kind: "tunnel",
        isAddon: true,
      },
      httpBaseUrl: "https://amber-fox.trycloudflare.com/",
      reachability: "public",
      source: "server",
    });

    expect(isCloudflareQuickTunnelEndpoint(byProviderOnly)).toBe(true);
    expect(isCloudflareQuickTunnelEndpoint(lanEndpoint)).toBe(false);
    expect(isCloudflareQuickTunnelEndpoint(tailscaleEndpoint)).toBe(false);
  });

  it("merges a live quick tunnel URL without duplicates and replaces stale entries", () => {
    const running: ServerQuickTunnelState = {
      enabled: true,
      status: "running",
      url: "https://amber-fox.trycloudflare.com",
      error: null,
    };

    const merged = mergeAdvertisedEndpointsWithQuickTunnel([lanEndpoint], running);
    expect(merged).toHaveLength(2);
    expect(merged[1]?.id).toBe("cloudflare-quick-tunnel:https://amber-fox.trycloudflare.com/");

    // Merging the same URL again returns the same list with no duplicates.
    const deduped = mergeAdvertisedEndpointsWithQuickTunnel(merged, running);
    expect(deduped).toBe(merged);

    // A restarted tunnel with a fresh slug replaces the stale entry.
    const rotated = mergeAdvertisedEndpointsWithQuickTunnel(merged, {
      enabled: true,
      status: "running",
      url: "https://quiet-river.trycloudflare.com/",
      error: null,
    });
    expect(rotated).toHaveLength(2);
    expect(rotated[1]?.httpBaseUrl).toBe("https://quiet-river.trycloudflare.com/");

    // Turning quick tunnel off drops any cached quick tunnel endpoint while keeping LAN.
    const cleared = mergeAdvertisedEndpointsWithQuickTunnel(
      rotated,
      DEFAULT_SERVER_QUICK_TUNNEL_STATE,
    );
    expect(cleared).toEqual([lanEndpoint]);

    // When quick tunnel state is absent, existing endpoints stay untouched.
    expect(mergeAdvertisedEndpointsWithQuickTunnel(merged, null)).toBe(merged);

    // Malformed URLs never throw or corrupt the endpoint list.
    expect(
      mergeAdvertisedEndpointsWithQuickTunnel([lanEndpoint], {
        enabled: true,
        status: "running",
        url: "not a url",
        error: null,
      }),
    ).toEqual([lanEndpoint]);
  });
});

describe("resolveActiveHttpsTunnelProvider", () => {
  const disabledQuickTunnel = DEFAULT_SERVER_QUICK_TUNNEL_STATE;
  const startingQuickTunnel: ServerQuickTunnelState = {
    enabled: true,
    status: "starting",
    url: null,
    error: null,
  };
  const runningQuickTunnel: ServerQuickTunnelState = {
    enabled: true,
    status: "running",
    url: "https://amber-fox.trycloudflare.com/",
    error: null,
  };
  const erroredQuickTunnel: ServerQuickTunnelState = {
    enabled: true,
    status: "error",
    url: null,
    error: "cloudflared failed",
  };

  it.each([
    {
      label: "defaults to none when nothing is enabled",
      input: {
        desktopExposureState: {
          tailscaleServeEnabled: false,
          cloudflareQuickTunnelEnabled: false,
        },
        tailscaleAvailable: false,
        quickTunnel: disabledQuickTunnel,
      },
      expected: "none",
    },
    {
      label: "selects tailscale when desktop Tailscale Serve is enabled",
      input: {
        desktopExposureState: {
          tailscaleServeEnabled: true,
          cloudflareQuickTunnelEnabled: false,
        },
        tailscaleAvailable: false,
        quickTunnel: disabledQuickTunnel,
      },
      expected: "tailscale",
    },
    {
      label: "selects tailscale when a MagicDNS endpoint is actively serving",
      input: {
        desktopExposureState: {
          tailscaleServeEnabled: false,
          cloudflareQuickTunnelEnabled: false,
        },
        tailscaleAvailable: true,
        quickTunnel: null,
      },
      expected: "tailscale",
    },
    {
      label: "selects cloudflare while live quick tunnel is starting, running, or errored",
      input: {
        desktopExposureState: {
          tailscaleServeEnabled: false,
          cloudflareQuickTunnelEnabled: false,
        },
        tailscaleAvailable: false,
        quickTunnel: startingQuickTunnel,
      },
      expected: "cloudflare",
    },
    {
      label: "selects cloudflare on non-desktop web servers when running",
      input: {
        desktopExposureState: null,
        tailscaleAvailable: false,
        quickTunnel: runningQuickTunnel,
      },
      expected: "cloudflare",
    },
    {
      label: "keeps cloudflare selected on error so retry UI stays visible",
      input: {
        desktopExposureState: null,
        tailscaleAvailable: false,
        quickTunnel: erroredQuickTunnel,
      },
      expected: "cloudflare",
    },
    {
      label: "falls back to desktop persisted quick tunnel flag before server config loads",
      input: {
        desktopExposureState: {
          tailscaleServeEnabled: false,
          cloudflareQuickTunnelEnabled: true,
        },
        tailscaleAvailable: false,
        quickTunnel: null,
      },
      expected: "cloudflare",
    },
    {
      label: "prefers live disabled server state over stale desktop persisted flag",
      input: {
        desktopExposureState: {
          tailscaleServeEnabled: false,
          cloudflareQuickTunnelEnabled: true,
        },
        tailscaleAvailable: false,
        quickTunnel: disabledQuickTunnel,
      },
      expected: "none",
    },
  ] as const)("$label", ({ input, expected }) => {
    expect(resolveActiveHttpsTunnelProvider(input)).toBe(expected);
  });
});
