import { useAtomMount, useAtomValue } from "@effect/atom-react";
import {
  isValidDiscordRpcClientId,
  resolveEffectiveDiscordRpcClientId,
  type DiscordRpcPresenceContext,
  type DiscordRpcSettings,
} from "@zerocode/contracts/discord-rpc";
import { buildDiscordRpcActivity, isValidDiscordRpcHttpsUrl } from "@zerocode/shared/discordRpc";
import { T, useGT, useMessages } from "gt-react";
import { EyeIcon, EyeOffIcon, RefreshCwIcon, ShieldCheckIcon, TerminalIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { cn } from "../../../lib/utils";
import {
  discordRpcBridgeSubscriptionAtom,
  discordRpcLiveContextAtom,
  discordRpcStatusAtom,
  isDiscordRpcSetByDesktopApp,
  reconnectDiscordRpc,
  refreshDiscordRpcState,
} from "../../../state/discordRpc";
import { usePrimaryEnvironment } from "../../../state/environments";
import {
  APP_SESSION_STARTED_AT_MS,
  buildDiscordPresenceContext,
  useActiveDiscordWorkspaceSnapshot,
} from "../../discordRpc/useActiveDiscordWorkspaceSnapshot";
import { ZeroCodeAppIcon } from "../../ZeroCodeAppIcon";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import {
  ACTIVITY_HEADER_LABELS,
  AUDIT_FIELD_LABELS,
  PREVIEW_SCENARIOS,
  buildIdleSampleContext,
  buildPrivateSampleContext,
  buildWorkingSampleContext,
  formatPreviewElapsed,
  type PreviewScenario,
} from "./discordRpcPreviewScenarios";

function DiscordRpcActivityPreviewBody({
  settings,
  previewContext,
}: {
  readonly settings: DiscordRpcSettings;
  readonly previewContext: DiscordRpcPresenceContext;
}) {
  const gt = useGT();
  const m = useMessages();

  // Always preview with `enabled: true` so users can verify privacy rules before enabling.
  const preview = buildDiscordRpcActivity({ ...settings, enabled: true }, previewContext);
  const activity = preview.activity;
  const elapsedPreview = formatPreviewElapsed(settings.timestampMode, activity?.startTimestampSec);

  const largeImageUrl =
    activity?.largeImageKey && isValidDiscordRpcHttpsUrl(activity.largeImageKey)
      ? activity.largeImageKey
      : null;
  const smallImageUrl =
    activity?.smallImageKey && isValidDiscordRpcHttpsUrl(activity.smallImageKey)
      ? activity.smallImageKey
      : null;

  return (
    <>
      <div
        className="rounded-lg border border-border/70 bg-background/70 p-3.5"
        data-discord-rpc-activity-preview
      >
        <div className="mb-2.5 flex items-center justify-between gap-2">
          <span className="text-2xs font-semibold tracking-wider text-muted-foreground uppercase">
            {m(ACTIVITY_HEADER_LABELS[settings.activityType])}
          </span>
          {!settings.enabled ? (
            <span className="text-2xs text-muted-foreground">
              <T>Preview (paused)</T>
            </span>
          ) : null}
        </div>

        {!preview.visible || activity === null ? (
          <div className="flex items-center gap-3 py-2 text-xs text-muted-foreground">
            <span className="flex size-10 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-muted/50">
              <EyeOffIcon className="size-4 text-muted-foreground" />
            </span>
            <div className="min-w-0 space-y-0.5">
              <p className="font-medium text-foreground">
                {preview.hiddenByIdle ? <T>Presence hidden while idle</T> : <T>Presence hidden</T>}
              </p>
              <p className="text-muted-foreground">
                <T>Nothing will appear on your Discord profile in this state.</T>
              </p>
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            <div className="flex items-start gap-3">
              <div
                className="relative size-14 shrink-0 rounded-lg border border-border/70 bg-muted/60"
                data-discord-preview-large-image
              >
                {largeImageUrl ? (
                  <img
                    src={largeImageUrl}
                    alt={activity.largeImageText ?? "ZeroCode"}
                    className="size-full rounded-[inherit] object-cover"
                  />
                ) : (
                  <ZeroCodeAppIcon className="size-full rounded-[inherit] object-cover" />
                )}
                {settings.showSmallImage ? (
                  <span
                    className="absolute -right-1 -bottom-1 flex size-5 items-center justify-center overflow-hidden rounded-full border-2 border-card bg-secondary ring-1 ring-border/70"
                    data-discord-preview-small-image
                  >
                    {smallImageUrl ? (
                      <img
                        src={smallImageUrl}
                        alt={activity.smallImageText ?? ""}
                        className="size-full object-cover"
                      />
                    ) : (
                      <TerminalIcon className="size-2.5 text-foreground" />
                    )}
                  </span>
                ) : null}
              </div>

              <div className="min-w-0 flex-1 space-y-0.5 pt-0.5">
                <p className="truncate text-sm font-semibold leading-tight text-foreground">
                  ZeroCode
                </p>
                {activity.details ? (
                  <p
                    className="truncate text-xs leading-snug text-foreground/90"
                    data-discord-preview-details
                  >
                    {activity.details}
                  </p>
                ) : null}
                {activity.state ? (
                  <p
                    className="truncate text-xs leading-snug text-muted-foreground"
                    data-discord-preview-state
                  >
                    {activity.state}
                  </p>
                ) : null}
                {elapsedPreview ? (
                  <p
                    className="font-mono text-2xs tabular-nums text-muted-foreground"
                    data-discord-preview-elapsed
                  >
                    {gt("{elapsed} elapsed", { elapsed: elapsedPreview })}
                  </p>
                ) : null}
              </div>
            </div>

            {activity.buttons && activity.buttons.length > 0 ? (
              <div
                className={cn(
                  "grid gap-2",
                  activity.buttons.length === 2 ? "grid-cols-1 sm:grid-cols-2" : "grid-cols-1",
                )}
                data-discord-preview-buttons
              >
                {activity.buttons.map((button) => (
                  <div
                    key={`${button.label}\0${button.url}`}
                    className="truncate rounded-md border border-border/70 bg-secondary/70 px-3 py-1.5 text-center text-xs font-medium text-secondary-foreground"
                  >
                    {button.label}
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        )}
      </div>

      <div
        className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-t border-border/50 pt-2.5 text-xs"
        data-discord-rpc-privacy-audit
      >
        <span className="inline-flex items-center gap-1 font-medium text-muted-foreground">
          <ShieldCheckIcon className="size-3.5 text-foreground/75" />
          <T>Privacy audit</T>
        </span>

        {preview.hiddenByIdle ? (
          <Badge variant="info" size="sm">
            {gt("Hidden while idle")}
          </Badge>
        ) : null}
        {preview.maskedByPrivateProject ? (
          <Badge variant="warning" size="sm">
            {gt("Masked by private project rule")}
          </Badge>
        ) : null}
        {preview.maskedByEphemeral ? (
          <Badge variant="warning" size="sm">
            {gt("Masked in ephemeral chat")}
          </Badge>
        ) : null}

        {preview.visible ? (
          <span className="inline-flex items-center gap-1 text-muted-foreground">
            <EyeIcon className="size-3 shrink-0 text-foreground/70" />
            <span>
              {preview.visibleFields.length > 0
                ? gt("Visible: {fields}", {
                    fields: preview.visibleFields
                      .map((field) => m(AUDIT_FIELD_LABELS[field]))
                      .join(", "),
                  })
                : gt("Visible: ZeroCode only")}
            </span>
          </span>
        ) : null}

        {preview.redactedFields.length > 0 ? (
          <span className="inline-flex items-center gap-1 text-muted-foreground">
            <EyeOffIcon className="size-3 shrink-0 text-muted-foreground" />
            <span>
              {gt("Hidden: {fields}", {
                fields: preview.redactedFields
                  .map((field) => m(AUDIT_FIELD_LABELS[field]))
                  .join(", "),
              })}
            </span>
          </span>
        ) : null}
      </div>
    </>
  );
}

/** Mounted only when previewing Live without an active coordinator context, avoiding store subscriptions for sample tabs. */
function LiveFallbackDiscordRpcPreview({
  settings,
  fallbackContext,
}: {
  readonly settings: DiscordRpcSettings;
  readonly fallbackContext: DiscordRpcPresenceContext;
}) {
  const workspaceSnapshot = useActiveDiscordWorkspaceSnapshot();
  const previewContext = workspaceSnapshot.hasActiveWorkspace
    ? buildDiscordPresenceContext(workspaceSnapshot, {
        isWindowFocused: true,
        isUserIdle: false,
        threadStartedAtMs: APP_SESSION_STARTED_AT_MS,
        turnStartedAtMs:
          workspaceSnapshot.agentStatus === "working"
            ? (workspaceSnapshot.shellWorkingStartedAtMs ?? APP_SESSION_STARTED_AT_MS)
            : null,
      })
    : fallbackContext;

  return <DiscordRpcActivityPreviewBody settings={settings} previewContext={previewContext} />;
}

export function DiscordRpcPreviewCard({ settings }: { readonly settings: DiscordRpcSettings }) {
  useAtomMount(discordRpcBridgeSubscriptionAtom);

  const gt = useGT();
  const m = useMessages();
  const status = useAtomValue(discordRpcStatusAtom);
  const liveCoordinatorContext = useAtomValue(discordRpcLiveContextAtom);
  const primaryEnvironment = usePrimaryEnvironment();
  const primaryEnvironmentId = primaryEnvironment?.environmentId ?? null;
  const setByDesktopApp = isDiscordRpcSetByDesktopApp(primaryEnvironment);
  const [scenario, setScenario] = useState<PreviewScenario>("live");
  const [reconnecting, setReconnecting] = useState(false);

  // oxlint-disable-next-line zerocode/no-unreasoned-state-sync -- loads the latest Discord RPC transport status when opening Discord Rich Presence settings
  useEffect(() => {
    void refreshDiscordRpcState(primaryEnvironmentId);
  }, [primaryEnvironmentId]);

  const effectiveClientId = resolveEffectiveDiscordRpcClientId(settings.clientId);

  const statusPill = (() => {
    if (setByDesktopApp) {
      return {
        variant: "secondary" as const,
        label: gt("Set in the desktop app"),
      };
    }
    if (!settings.enabled) {
      return {
        variant: "secondary" as const,
        label: gt("Disabled"),
      };
    }
    if (status.connectionState === "connected") {
      return {
        variant: "success" as const,
        label: status.discordUsername
          ? gt("Connected as @{username}", { username: status.discordUsername })
          : gt("Connected"),
      };
    }
    if (status.connectionState === "connecting") {
      return {
        variant: "info" as const,
        label: gt("Connecting…"),
      };
    }
    if (status.connectionState === "missing_client_id" || effectiveClientId.length === 0) {
      return {
        variant: "warning" as const,
        label: !isValidDiscordRpcClientId(settings.clientId)
          ? gt("Invalid Application ID")
          : gt("Application ID required"),
      };
    }
    if (status.connectionState === "error") {
      return {
        variant: "error" as const,
        label: gt("Error"),
      };
    }
    return {
      variant: "warning" as const,
      label: gt("Discord not detected"),
    };
  })();

  const handleReconnect = async () => {
    if (!settings.enabled || reconnecting) return;
    setReconnecting(true);
    await reconnectDiscordRpc(primaryEnvironmentId);
    setReconnecting(false);
  };

  const sampleContext =
    scenario === "idle"
      ? buildIdleSampleContext(m)
      : scenario === "private"
        ? buildPrivateSampleContext(settings.hiddenProjectNames, m)
        : buildWorkingSampleContext(m);

  const useLiveSnapshotFallback = scenario === "live" && liveCoordinatorContext === null;
  const resolvedContext =
    scenario === "live" && liveCoordinatorContext !== null ? liveCoordinatorContext : sampleContext;

  return (
    <div
      className="space-y-3 rounded-xl border border-border/70 bg-card p-3.5 sm:p-4"
      data-slot="discord-rpc-preview-card"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Badge variant={statusPill.variant} data-discord-rpc-status-pill>
            {statusPill.label}
          </Badge>
          {setByDesktopApp ? (
            <span className="text-xs text-muted-foreground">
              <T>
                This server runs in ZeroCode Desktop. Turn Discord on or off in the settings there.
              </T>
            </span>
          ) : settings.enabled && status.transport === "none" && effectiveClientId.length > 0 ? (
            <span className="text-xs text-muted-foreground">
              <T>Requires ZeroCode Desktop or a connected local server</T>
            </span>
          ) : null}
          {settings.enabled && status.connectionState === "error" && status.lastError ? (
            <span className="truncate text-xs text-destructive-foreground">{status.lastError}</span>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div
            role="tablist"
            aria-label={gt("Preview scenario")}
            className="inline-flex items-center rounded-lg border border-border/70 bg-muted/50 p-0.5"
          >
            {PREVIEW_SCENARIOS.map((entry) => {
              const selected = scenario === entry.id;
              return (
                <button
                  key={entry.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  data-discord-preview-scenario={entry.id}
                  onClick={() => setScenario(entry.id)}
                  className={cn(
                    "cursor-pointer rounded-md px-2 py-1 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                    selected
                      ? "bg-background text-foreground shadow-xs/5"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {m(entry.label)}
                </button>
              );
            })}
          </div>
          <Button
            size="xs"
            variant="outline"
            disabled={!settings.enabled || setByDesktopApp || reconnecting}
            onClick={() => void handleReconnect()}
          >
            <RefreshCwIcon className="size-3.5" />
            {reconnecting ? gt("Reconnecting…") : gt("Reconnect")}
          </Button>
        </div>
      </div>

      {useLiveSnapshotFallback ? (
        <LiveFallbackDiscordRpcPreview settings={settings} fallbackContext={sampleContext} />
      ) : (
        <DiscordRpcActivityPreviewBody settings={settings} previewContext={resolvedContext} />
      )}
    </div>
  );
}
