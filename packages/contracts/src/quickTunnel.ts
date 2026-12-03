import * as Schema from "effect/Schema";

export const HttpsTunnelProvider = Schema.Literals(["none", "tailscale", "cloudflare"]);
export type HttpsTunnelProvider = typeof HttpsTunnelProvider.Type;

export const QuickTunnelStatus = Schema.Literals(["disabled", "starting", "running", "error"]);
export type QuickTunnelStatus = typeof QuickTunnelStatus.Type;

export const ServerQuickTunnelState = Schema.Struct({
  enabled: Schema.Boolean,
  status: QuickTunnelStatus,
  url: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
});
export type ServerQuickTunnelState = typeof ServerQuickTunnelState.Type;

export const DEFAULT_SERVER_QUICK_TUNNEL_STATE: ServerQuickTunnelState = {
  enabled: false,
  status: "disabled",
  url: null,
  error: null,
};

export const ServerSetQuickTunnelEnabledInput = Schema.Struct({
  enabled: Schema.Boolean,
});
export type ServerSetQuickTunnelEnabledInput = typeof ServerSetQuickTunnelEnabledInput.Type;
