import { Link, useSearch } from "@tanstack/react-router";
import type { SshHost, SshSession } from "@zerocode/contracts/ssh";
import { T, useGT } from "gt-react";
import {
  ChevronLeftIcon,
  Columns2Icon,
  KeyRoundIcon,
  PlusIcon,
  ServerIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";
import { cn } from "../../lib/utils";
import { AppRouteModal, AppRouteModalClose } from "../AppRouteModal";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { SshAuthDialog } from "./SshAuthDialog";
import { SshFailure, SshOriginPicker } from "./SshControls";
import { SshHostEditor, type HostSubmit } from "./SshHostEditor";
import { SshHostImport } from "./SshHostImport";
import { SshKeys } from "./SshKeys";
import { SshLibrary } from "./SshLibrary";
import { SshTerminal } from "./SshTerminal";
import { DEVICE_ORIGIN, sshAddress } from "./sshWorkspace.logic";
import {
  reportSshError,
  useSshOrigins,
  useSshWorkspace,
  type SshOrigin,
  type SshWorkspace,
} from "./useSshWorkspace";

export function SshPage() {
  const gt = useGT();
  const search = useSearch({ from: "/_chat/ssh" });
  const { origins, active, isReady, setPicked } = useSshOrigins(
    search.view === "import" && window.desktopBridge?.sshRequest ? DEVICE_ORIGIN : search.via,
  );
  return (
    <AppRouteModal label={gt("SSH hosts")}>
      <header className="flex min-h-13 shrink-0 items-center gap-2 border-b ps-4 pe-2">
        <ServerIcon className="hidden size-4 text-muted-foreground sm:block" />
        <h1 className="me-auto truncate text-sm font-semibold">
          <T>SSH hosts</T>
        </h1>
        {origins.length > 0 && (
          <SshOriginPicker origins={origins} active={active} pick={setPicked} />
        )}
        <AppRouteModalClose />
      </header>
      {active && !active.unavailable ? (
        <SshSource
          key={active.id}
          origin={active}
          initialView={search.view}
          initialId={search.via === active.id ? search.session : undefined}
        />
      ) : (
        <div className="m-auto flex max-w-md flex-col items-center gap-4 p-6 text-center">
          {!isReady && !active ? (
            <Spinner />
          ) : (
            <>
              <ServerIcon className="size-8 text-muted-foreground" />
              <h2 className="text-lg font-semibold">
                <T>Choose a ZeroCode machine</T>
              </h2>
              <p className="text-sm text-muted-foreground">
                {active?.unavailable ??
                  (origins.length
                    ? gt(
                        "This machine is unavailable. Select another machine to see its hosts and keys.",
                      )
                    : gt(
                        "Connect a ZeroCode machine to reach SSH servers from its network. For direct connections, open the desktop app.",
                      ))}
              </p>
              <Button render={<Link to="/settings/connections" />}>
                <T>Manage connections</T>
              </Button>
            </>
          )}
        </div>
      )}
    </AppRouteModal>
  );
}

function SshSource({
  origin,
  initialView,
  initialId,
}: {
  origin: SshOrigin;
  initialView?: string | undefined;
  initialId?: string | undefined;
}) {
  const state = useSshWorkspace(origin);
  if (state.failure)
    return (
      <div className="m-auto grid max-w-md gap-3 p-6">
        <SshFailure message={state.failure} />
        <Button onClick={state.retry}>
          <T>Try again</T>
        </Button>
      </div>
    );
  if (!state.catalog)
    return (
      <div className="m-auto">
        <Spinner />
      </div>
    );
  return (
    <SshContent
      workspace={{ ...state, catalog: state.catalog }}
      initialView={initialView}
      initialId={initialId}
    />
  );
}

function SshContent({
  workspace,
  initialView,
  initialId,
}: {
  workspace: SshWorkspace;
  initialView?: string | undefined;
  initialId?: string | undefined;
}) {
  const gt = useGT();
  const { catalog, sessions, prompts } = workspace;
  const [keys, setKeys] = useState(initialView === "keys" || initialView === "import");
  const [importOnOpen, setImportOnOpen] = useState(initialView === "import");
  const [library, setLibrary] = useState(!initialId && !initialView && catalog.hosts.length > 0);
  const [editor, setEditor] = useState<{ host?: SshHost | undefined; index: number }>({ index: 0 });
  const [current, focus] = useState(initialId);
  const [secondary, split] = useState<string>();
  const visible = sessions;
  const active = visible.find((session) => session.id === current);
  const second = visible.find((session) => session.id === secondary);
  const prompt = prompts.find((item) =>
    sessions.some((session) => session.id === item.sessionId && session.status !== "exited"),
  );
  const pending = prompt
    ? sessions.find((session) => session.id === prompt.sessionId && session.status !== "exited")
    : undefined;
  const showSession = (id: string) => {
    setLibrary(false);
    focus(id);
    if (id === secondary) split(current);
  };
  const disconnectTab = (id: string) => {
    workspace.dismiss(id);
    if (id === current) {
      focus(secondary);
      split(undefined);
    }
    if (id === secondary) split(undefined);
  };
  const edit = (host?: SshHost) => {
    setEditor((previous) => ({ host, index: previous.index + 1 }));
    setLibrary(false);
    focus(undefined);
    split(undefined);
  };
  const connect = async (host: SshHost) => {
    const session = await workspace.connect(host);
    showSession(session.id);
  };
  const save: HostSubmit = async (host, action) => {
    if (action !== "once") await workspace.change({ type: "saveHost", host });
    if (action === "save") {
      toastManager.add({ type: "success", title: gt("{name} saved", { name: host.label }) });
      edit();
      setLibrary(true);
    } else {
      await connect(host);
    }
  };
  const terminal = (session: SshSession) => (
    <SshTerminal
      key={session.id}
      workspace={workspace}
      session={session}
      edit={edit}
      reconnect={() => void connect(session.host).catch(reportSshError)}
    />
  );
  return (
    <>
      <div className="flex min-h-11 shrink-0 items-center gap-3 overflow-hidden border-b px-3">
        <ToggleGroup
          value={[keys ? "keys" : "hosts"]}
          onValueChange={([next]) => {
            if (next) {
              setKeys(next === "keys");
              setImportOnOpen(false);
            }
          }}
          aria-label={gt("SSH workspace")}
        >
          <Toggle value="hosts">
            <ServerIcon />
            <T>Hosts</T>
          </Toggle>
          <Toggle value="keys">
            <KeyRoundIcon />
            <T>Keys</T>
          </Toggle>
        </ToggleGroup>
        {visible.length > 0 && (
          <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
            {visible.map((session) => (
              <div
                key={session.id}
                className={cn(
                  "flex shrink-0 items-center gap-0.5 rounded-md",
                  !keys && (session.id === current || session.id === secondary) && "bg-accent",
                )}
              >
                <Button
                  size="sm"
                  variant="ghost"
                  aria-pressed={!keys && session.id === current}
                  aria-label={sshAddress(session.host)}
                  onClick={() => {
                    setKeys(false);
                    setImportOnOpen(false);
                    showSession(session.id);
                  }}
                >
                  <span
                    className={cn(
                      "size-1.5 rounded-full",
                      session.status === "connected"
                        ? "bg-success"
                        : session.status === "connecting"
                          ? "bg-warning"
                          : "bg-muted-foreground",
                    )}
                  />
                  <span className="max-w-36 truncate">{session.host.label}</span>
                </Button>
                {session.status === "exited" && (
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-label={gt("Close {name}", { name: session.host.label })}
                    onClick={() => disconnectTab(session.id)}
                  >
                    <XIcon />
                  </Button>
                )}
                {active && !keys && session.id !== current && (
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-pressed={session.id === secondary}
                    aria-label={gt("Split with {name}", { name: session.host.label })}
                    onClick={() => split(session.id === secondary ? undefined : session.id)}
                  >
                    <Columns2Icon />
                  </Button>
                )}
              </div>
            ))}
            <Button
              size="icon-sm"
              variant="ghost-muted"
              aria-label={gt("New connection")}
              onClick={() => {
                setKeys(false);
                setImportOnOpen(false);
                edit();
              }}
            >
              <PlusIcon />
            </Button>
          </div>
        )}
      </div>
      {keys ? (
        <SshKeys workspace={workspace} importOnOpen={importOnOpen} />
      ) : (
        <div className="flex min-h-0 flex-1">
          <aside
            className={cn(
              "w-full shrink-0 flex-col border-e bg-muted/25 md:flex md:w-64 lg:w-72",
              library ? "flex" : "hidden",
            )}
          >
            <SshLibrary
              workspace={workspace}
              activeId={active?.host.id ?? editor.host?.id}
              edit={edit}
              connect={(host) => void connect(host).catch(reportSshError)}
              remove={(id) => {
                if (editor.host?.id === id && !active) edit();
              }}
            />
          </aside>
          <main className={cn("min-w-0 flex-1 flex-col md:flex", library ? "hidden" : "flex")}>
            <div className="flex shrink-0 justify-between p-1 md:hidden">
              <Button variant="ghost-muted" size="sm" onClick={() => setLibrary(true)}>
                <ChevronLeftIcon />
                <T>All hosts</T>
              </Button>
              <SshHostImport workspace={workspace} onImported={() => setLibrary(true)} />
            </div>
            {current && !active && (
              <div className="px-4 pt-3">
                <SshFailure
                  message={gt(
                    "This SSH session is no longer available. Open a new connection to continue.",
                  )}
                />
              </div>
            )}
            {active ? (
              <div className="flex min-h-0 flex-1 flex-col divide-y xl:flex-row xl:divide-x xl:divide-y-0">
                {terminal(active)}
                {second && terminal(second)}
              </div>
            ) : (
              <div className="min-h-0 flex-1 scroll-pb-28 overflow-y-auto scrollbar-gutter-both">
                <div className="mx-auto max-w-xl px-5 pt-4 sm:px-8 sm:pt-5">
                  <SshHostEditor
                    key={editor.index}
                    workspace={workspace}
                    host={editor.host}
                    submit={save}
                    onCancel={editor.host ? () => edit() : undefined}
                  />
                </div>
              </div>
            )}
          </main>
        </div>
      )}
      {prompt && pending && (
        <SshAuthDialog key={prompt.id} workspace={workspace} session={pending} prompt={prompt} />
      )}
    </>
  );
}
