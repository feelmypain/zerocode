import type {
  AdvertisedEndpoint,
  HttpsTunnelProvider,
  QuickTunnelStatus,
  ServerQuickTunnelState,
} from "@zerocode/contracts";
import { T, useGT } from "gt-react";
import { CheckIcon } from "lucide-react";
import { useId, type KeyboardEvent } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { cn } from "../../lib/utils";
import { ManagedNotice } from "../ManagedPolicy";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SettingsRow } from "./settingsLayout";

export interface RemoteHttpsTunnelSettingsProps {
  readonly activeProvider: HttpsTunnelProvider;
  readonly showTailscaleOption: boolean;
  readonly tailscaleEndpoint: AdvertisedEndpoint | null;
  readonly tailscaleUnavailableHint: string;
  readonly isUpdatingTailscale: boolean;
  readonly canManageQuickTunnel: boolean;
  readonly quickTunnel: ServerQuickTunnelState | null;
  readonly isUpdatingQuickTunnel: boolean;
  readonly pendingProvider?: HttpsTunnelProvider | null | undefined;
  readonly quickTunnelMutationError?: string | null | undefined;
  readonly remoteClientsDenial?: string | undefined;
  readonly onSelectProvider: (provider: HttpsTunnelProvider) => void;
  readonly onConfigureTailscalePort?: (() => void) | undefined;
  readonly onRetryQuickTunnel?: (() => void) | undefined;
}

function TunnelEndpointUrlBar({ url }: { readonly url: string }) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard<string>({
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Could not copy tunnel URL"),
          description: error.message,
        }),
      );
    },
  });

  return (
    <div className="flex items-center gap-2 rounded-md border border-border/60 bg-background/60 px-2.5 py-1.5">
      <SharedTooltipTrigger
        render={
          <code className="min-w-0 flex-1 truncate font-mono text-2xs text-foreground">{url}</code>
        }
        label={url}
      />
      <div className="shrink-0">
        <Button size="xs" variant="ghost" onClick={() => copyToClipboard(url, url)}>
          {isCopied ? gt("Copied", { $context: "clipboard copy confirmation" }) : gt("Copy URL")}
        </Button>
      </div>
    </div>
  );
}

function TailscaleTunnelStatusPanel({
  tailscaleEndpoint,
  tailscaleUnavailableHint,
  isUpdatingTailscale,
  isMutating,
  remoteClientsDenial,
  onConfigureTailscalePort,
  onDisable,
}: {
  readonly tailscaleEndpoint: AdvertisedEndpoint | null;
  readonly tailscaleUnavailableHint: string;
  readonly isUpdatingTailscale: boolean;
  readonly isMutating: boolean;
  readonly remoteClientsDenial: string | undefined;
  readonly onConfigureTailscalePort: (() => void) | undefined;
  readonly onDisable: () => void;
}) {
  const gt = useGT();

  return (
    <div className="space-y-2 rounded-lg border border-border/60 bg-muted/20 px-3 py-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          {isUpdatingTailscale ? (
            <Badge variant="secondary">
              <Spinner size="sm" />
              <T>Restarting…</T>
            </Badge>
          ) : tailscaleEndpoint?.status === "available" ? (
            <Badge variant="success">{gt("Active", { $context: "HTTPS tunnel status" })}</Badge>
          ) : (
            <Badge variant="warning">
              {gt("Unavailable", { $context: "HTTPS tunnel status" })}
            </Badge>
          )}
          <span className="text-xs font-medium text-foreground">
            <T>Tailscale MagicDNS</T>
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          {tailscaleEndpoint && onConfigureTailscalePort ? (
            <Button
              size="xs"
              variant="outline"
              disabled={isMutating || remoteClientsDenial !== undefined}
              onClick={onConfigureTailscalePort}
            >
              <T>Change port</T>
            </Button>
          ) : null}
          <Button size="xs" variant="destructive-outline" disabled={isMutating} onClick={onDisable}>
            {gt("Disable", { $context: "turn off HTTPS tunnel" })}
          </Button>
        </div>
      </div>
      {tailscaleEndpoint?.status === "available" ? (
        <TunnelEndpointUrlBar url={tailscaleEndpoint.httpBaseUrl} />
      ) : (
        <p className="text-xs text-muted-foreground">{tailscaleUnavailableHint}</p>
      )}
    </div>
  );
}

function CloudflareTunnelStatusPanel({
  status,
  url,
  error,
  mutationError,
  isStopping,
  isMutating,
  remoteClientsDenial,
  onRetry,
}: {
  readonly status: QuickTunnelStatus;
  readonly url: string | null;
  readonly error: string | null;
  readonly mutationError: string | null;
  readonly isStopping: boolean;
  readonly isMutating: boolean;
  readonly remoteClientsDenial: string | undefined;
  readonly onRetry: (() => void) | undefined;
}) {
  const gt = useGT();

  return (
    <div className="space-y-2 rounded-lg border border-border/60 bg-muted/20 px-3 py-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          {isStopping ? (
            <Badge variant="secondary">
              <Spinner size="sm" />
              <T>Stopping…</T>
            </Badge>
          ) : status === "error" ? (
            <Badge variant="error">{gt("Error", { $context: "HTTPS tunnel status" })}</Badge>
          ) : status === "running" && url ? (
            <Badge variant="success">{gt("Active", { $context: "HTTPS tunnel status" })}</Badge>
          ) : (
            <Badge variant="secondary">
              <Spinner size="sm" />
              <T>Starting…</T>
            </Badge>
          )}
          <span className="text-xs font-medium text-foreground">
            <T>Cloudflare Quick Tunnel</T>
          </span>
        </div>
        {status === "error" && !isStopping && onRetry ? (
          <Button
            size="xs"
            variant="outline"
            disabled={isMutating || remoteClientsDenial !== undefined}
            onClick={onRetry}
          >
            {gt("Retry", { $context: "retry starting tunnel" })}
          </Button>
        ) : null}
      </div>

      {isStopping ? (
        <p className="text-xs text-muted-foreground">
          <T>Stopping the try.cloudflare.com tunnel…</T>
        </p>
      ) : status === "error" ? (
        <p className="text-xs text-destructive">
          {error ?? gt("Cloudflare Quick Tunnel failed to start.")}
        </p>
      ) : status === "running" && url ? (
        <>
          <TunnelEndpointUrlBar url={url} />
          <p className="text-2xs leading-relaxed text-muted-foreground">
            <T>
              Ready in Authorized clients QR codes. This public temporary URL changes when the
              server restarts. ZeroCode pairing and session auth still protect access.
            </T>
          </p>
          {mutationError ? <p className="text-xs text-destructive">{mutationError}</p> : null}
        </>
      ) : (
        <p className="text-xs text-muted-foreground">
          <T>Opening a temporary try.cloudflare.com tunnel…</T>
        </p>
      )}
    </div>
  );
}

export function RemoteHttpsTunnelSettings({
  activeProvider,
  showTailscaleOption,
  tailscaleEndpoint,
  tailscaleUnavailableHint,
  isUpdatingTailscale,
  canManageQuickTunnel,
  quickTunnel,
  isUpdatingQuickTunnel,
  pendingProvider = null,
  quickTunnelMutationError = null,
  remoteClientsDenial,
  onSelectProvider,
  onConfigureTailscalePort,
  onRetryQuickTunnel,
}: RemoteHttpsTunnelSettingsProps) {
  const gt = useGT();
  const groupId = useId();

  const options: ReadonlyArray<HttpsTunnelProvider> = [
    "none",
    ...(showTailscaleOption ? (["tailscale"] as const) : []),
    ...(canManageQuickTunnel || activeProvider === "cloudflare" ? (["cloudflare"] as const) : []),
  ];

  const isTailscaleUnavailable = showTailscaleOption && tailscaleEndpoint === null;
  const isMutating = isUpdatingTailscale || isUpdatingQuickTunnel;

  const isOptionDisabled = (provider: HttpsTunnelProvider): boolean => {
    if (isMutating) return true;
    if (provider === "none") return false;
    if (remoteClientsDenial !== undefined && activeProvider !== provider) return true;
    if (provider === "tailscale" && isTailscaleUnavailable && activeProvider !== "tailscale") {
      return true;
    }
    if (provider === "cloudflare" && !canManageQuickTunnel && activeProvider !== "cloudflare") {
      return true;
    }
    return false;
  };

  const optionTitle = (provider: HttpsTunnelProvider): string => {
    switch (provider) {
      case "none":
        return gt("Off", { $context: "HTTPS tunnel is off" });
      case "tailscale":
        return gt("Tailscale HTTPS");
      case "cloudflare":
        return gt("Cloudflare Quick Tunnel");
    }
  };

  const optionDescription = (provider: HttpsTunnelProvider): string => {
    switch (provider) {
      case "none":
        return gt("No direct HTTPS tunnel.");
      case "tailscale":
        return gt("Private HTTPS on your tailnet via Tailscale Serve.");
      case "cloudflare":
        return gt("Public temporary HTTPS URL via try.cloudflare.com. No account required.");
    }
  };

  const handleRadioKeyDown = (event: KeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
    let step = 0;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      step = 1;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      step = -1;
    }
    if (step === 0) return;

    for (let offset = 1; offset < options.length; offset += 1) {
      const nextIndex = (currentIndex + step * offset + options.length) % options.length;
      const nextProvider = options[nextIndex];
      if (!nextProvider || isOptionDisabled(nextProvider)) continue;
      event.preventDefault();
      if (nextProvider !== activeProvider) {
        onSelectProvider(nextProvider);
      }
      const nextButton = event.currentTarget
        .closest<HTMLElement>('[role="radiogroup"]')
        ?.querySelector<HTMLButtonElement>(`[data-https-tunnel-option="${nextProvider}"]`);
      nextButton?.focus();
      return;
    }
  };

  const isStoppingQuickTunnel = isUpdatingQuickTunnel && pendingProvider === "none";
  const isStartingQuickTunnel = isUpdatingQuickTunnel && pendingProvider === "cloudflare";
  const effectiveQuickTunnelStatus: QuickTunnelStatus = isStartingQuickTunnel
    ? "starting"
    : (quickTunnel?.status ?? "starting");
  const quickTunnelUrl = quickTunnel?.url ?? null;
  const quickTunnelError = quickTunnelMutationError ?? quickTunnel?.error ?? null;
  const showCloudflareDetails = activeProvider === "cloudflare" || isStartingQuickTunnel;
  const showTailscaleDetails = activeProvider === "tailscale" && !isStartingQuickTunnel;

  return (
    <SettingsRow
      id="remote-https-tunnel"
      title={gt("HTTPS tunnel")}
      description={gt(
        "Expose this backend over HTTPS for browser and mobile pairing without manual TLS setup.",
      )}
    >
      <div className="mt-3 mb-2 space-y-2.5">
        <div
          role="radiogroup"
          aria-label={gt("Direct HTTPS tunnel")}
          className={cn(
            "grid grid-cols-1 gap-2",
            options.length >= 3 ? "sm:grid-cols-3" : "sm:grid-cols-2",
          )}
        >
          {options.map((option, index) => {
            const isActive = activeProvider === option;
            const disabled = isOptionDisabled(option);
            const labelId = `${groupId}-${option}-label`;
            const descriptionId = `${groupId}-${option}-description`;
            return (
              <button
                key={option}
                type="button"
                role="radio"
                aria-checked={isActive}
                aria-labelledby={labelId}
                aria-describedby={descriptionId}
                data-https-tunnel-option={option}
                disabled={disabled}
                onClick={() => {
                  if (!disabled && option !== activeProvider) {
                    onSelectProvider(option);
                  }
                }}
                onKeyDown={(event) => handleRadioKeyDown(event, index)}
                className={cn(
                  "flex flex-col gap-1 rounded-lg border p-2.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  disabled ? "cursor-not-allowed opacity-60" : "cursor-pointer",
                  isActive
                    ? "border-primary bg-accent/30 ring-1 ring-inset ring-primary/30"
                    : disabled
                      ? "border-border/50 bg-background/40"
                      : "border-border/70 bg-background/60 hover:border-border hover:bg-accent/15",
                )}
              >
                <div className="flex items-center justify-between gap-1.5">
                  <span
                    id={labelId}
                    className={cn(
                      "text-xs font-medium",
                      isActive ? "text-foreground" : "text-foreground/85",
                    )}
                  >
                    {optionTitle(option)}
                  </span>
                  {isActive ? (
                    <span
                      aria-hidden="true"
                      className="flex size-4 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground"
                    >
                      <CheckIcon className="size-2.5" strokeWidth={2.75} />
                    </span>
                  ) : null}
                </div>
                <span id={descriptionId} className="text-2xs leading-snug text-muted-foreground">
                  {optionDescription(option)}
                </span>
                {option === "tailscale" && isTailscaleUnavailable ? (
                  <span className="mt-0.5 text-2xs leading-snug text-muted-foreground/80">
                    {tailscaleUnavailableHint}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>

        {remoteClientsDenial !== undefined ? (
          <ManagedNotice>{remoteClientsDenial}</ManagedNotice>
        ) : null}

        {showTailscaleDetails ? (
          <TailscaleTunnelStatusPanel
            tailscaleEndpoint={tailscaleEndpoint}
            tailscaleUnavailableHint={tailscaleUnavailableHint}
            isUpdatingTailscale={isUpdatingTailscale}
            isMutating={isMutating}
            remoteClientsDenial={remoteClientsDenial}
            onConfigureTailscalePort={onConfigureTailscalePort}
            onDisable={() => onSelectProvider("none")}
          />
        ) : null}

        {showCloudflareDetails ? (
          <CloudflareTunnelStatusPanel
            status={effectiveQuickTunnelStatus}
            url={quickTunnelUrl}
            error={quickTunnelError}
            mutationError={quickTunnelMutationError}
            isStopping={isStoppingQuickTunnel}
            isMutating={isMutating}
            remoteClientsDenial={remoteClientsDenial}
            onRetry={onRetryQuickTunnel}
          />
        ) : quickTunnelMutationError ? (
          <p className="text-xs text-destructive">{quickTunnelMutationError}</p>
        ) : null}
      </div>
    </SettingsRow>
  );
}
