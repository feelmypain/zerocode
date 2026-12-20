import { createFileRoute } from "@tanstack/react-router";

import { SshPage } from "../components/ssh/SshPage";

export const Route = createFileRoute("/_chat/ssh")({
  validateSearch: (raw: Record<string, unknown>) => ({
    ...(raw.view === "keys" || raw.view === "import" || raw.view === "connect"
      ? { view: raw.view }
      : {}),
    ...(typeof raw.via === "string" && raw.via.length <= 256 ? { via: raw.via } : {}),
    ...(typeof raw.session === "string" && raw.session.length <= 256
      ? { session: raw.session }
      : {}),
  }),
  component: SshPage,
});
