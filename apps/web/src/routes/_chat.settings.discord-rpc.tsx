import { createFileRoute } from "@tanstack/react-router";

import { DiscordRpcSettings } from "../components/settings/DiscordRpcSettings";

function SettingsDiscordRpcRoute() {
  return <DiscordRpcSettings />;
}

export const Route = createFileRoute("/_chat/settings/discord-rpc")({
  component: SettingsDiscordRpcRoute,
});
