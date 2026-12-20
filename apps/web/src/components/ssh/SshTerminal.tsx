import { useNavigate } from "@tanstack/react-router";
import {
  AuthOrchestrationOperateScope,
  AuthTerminalOperateScope,
  type ScopedThreadRef,
} from "@zerocode/contracts";
import {
  containsPrivateKey,
  isSshHybridExchange,
  type SshHost,
  type SshSession,
} from "@zerocode/contracts/ssh";
import { T, useGT, Var } from "gt-react";
import {
  EllipsisIcon,
  LockKeyholeIcon,
  PowerIcon,
  SearchIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useComposerDraftStore } from "../../composerDraftStore";
import { requestConfirmDialog } from "../../confirmDialog";
import { readTextFromClipboard, writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import { useStableCallback } from "../../hooks/useStableCallback";
import { readThreadShell, useQuietThreadShell } from "../../state/entities";
import { useEnvironment } from "../../state/environments";
import { useEnvironmentScope } from "../../state/session";
import { GhosttyTerminalSurface } from "../../terminal/ghostty/surface";
import { buildThreadRouteParams } from "../../threadRoutes";
import { terminalThemeFromApp } from "../ThreadTerminalDrawer";
import { getAppModalReturnThreadTarget, useCloseAppModal } from "../sidebar/mainAppLocation";
import { createTerminalInputWriter } from "../terminal/terminalInputWriter";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import {
  SshInspector,
  SshInstallDialog,
  SshSearchDialog,
  SshThreadDialog,
} from "./SshSessionDialogs";
import { reviewedOutput } from "./sshApproval";
import {
  attachSsh,
  sshAgentFor,
  stopSshAttachment,
  takeSshControl,
  useSshAttachment,
} from "./sshAttachment";
import { streamSshTerminal } from "./sshTerminalOutput";
import { plainSshOutput, sshAddress } from "./sshWorkspace.logic";
import { reportSshError, sshError, type SshWorkspace } from "./useSshWorkspace";

function useSshTerminal(workspace: SshWorkspace, session: SshSession, enabled: boolean) {
  const gt = useGT();
  const container = useRef<HTMLDivElement>(null);
  const surface = useRef<GhosttyTerminalSurface | null>(null);
  const [selected, setSelected] = useState(false);
  const [failure, setFailure] = useState<string>();
  const { ssh: client, outputs, origin } = workspace;
  const sessionId = session.id;
  const isReady = useStableCallback(() => enabled);
  const blocked = useStableCallback(() =>
    toastManager.add({
      type: "warning",
      title: gt("A private key cannot be pasted into a terminal. Use Import key instead."),
    }),
  );
  // oxlint-disable-next-line zerocode/no-unreasoned-state-sync -- Ghostty owns the canvas, focus, resize and terminal byte stream for one SSH session
  useEffect(() => {
    const mount = container.current;
    if (!mount || failure) return;
    let disposed = false;
    let live = false;
    let stop: (() => void) | undefined;
    const input = createTerminalInputWriter();
    const send = (data: string, manual = true) => {
      if (disposed || !live || !isReady()) return;
      if (manual) takeSshControl(origin.id, sessionId);
      if (containsPrivateKey(data)) {
        blocked();
        return;
      }
      void input(data, async (chunk) => {
        if (disposed || !live || !isReady()) return false;
        try {
          await client.request({ type: "write", sessionId, data: chunk });
          return true;
        } catch (cause) {
          reportSshError(cause);
          return false;
        }
      });
    };
    const observer = new MutationObserver(() =>
      surface.current?.setTheme(terminalThemeFromApp(mount)),
    );
    void GhosttyTerminalSurface.create(mount, {
      theme: terminalThemeFromApp(mount),
      font: { size: 13 },
      onData: send,
      onBinary: send,
      onReply: (data) => send(data, false),
      onResize: (cols, rows) => {
        if (!disposed && isReady())
          void client.request({ type: "resize", sessionId, cols, rows }).catch(reportSshError);
      },
      onSelectionChange: () => setSelected(!!surface.current?.getSelection()),
      beforeKey: (event) => {
        if (event.key === "Escape") event.stopPropagation();
        return true;
      },
      onLinkActivate: () => {},
      canActivateLink: () => false,
    })
      .then((terminal) => {
        if (disposed) {
          terminal.dispose();
          return;
        }
        surface.current = terminal;
        stop = streamSshTerminal(client, sessionId, outputs, {
          loading: () => {
            live = false;
          },
          resetAndWrite: (data) => {
            terminal.resetAndWrite(data);
            live = true;
          },
          write: (data) => terminal.write(data),
          fail: (cause) => setFailure(sshError(cause)),
        });
        observer.observe(document.documentElement, {
          attributes: true,
          attributeFilter: ["class", "style"],
        });
        terminal.resendSize();
        if (isReady()) terminal.focus();
      })
      .catch((cause) => {
        if (!disposed) setFailure(sshError(cause));
      });
    return () => {
      disposed = true;
      observer.disconnect();
      stop?.();
      surface.current?.dispose();
      surface.current = null;
    };
  }, [client, outputs, sessionId, origin.id, isReady, blocked, failure]);
  // oxlint-disable-next-line zerocode/no-unreasoned-state-sync -- resend the visible grid after authentication completes
  useEffect(() => {
    if (enabled) {
      surface.current?.resendSize();
      surface.current?.focus();
    }
  }, [enabled]);
  return { container, surface, selected, failure, retry: () => setFailure(undefined) };
}

export function SshTerminal({
  workspace,
  session,
  edit,
  reconnect,
}: {
  workspace: SshWorkspace;
  session: SshSession;
  edit: (host: SshHost) => void;
  reconnect: () => void;
}) {
  const gt = useGT();
  const { origin, ssh: client, catalog } = workspace;
  const { host, id, status } = session;
  const [dialog, setDialog] = useState<"install" | "details" | "thread">();
  const navigate = useNavigate();
  const [output, setOutput] = useState<string>();
  const target = getAppModalReturnThreadTarget();
  const thread = target?.kind === "server" ? target.threadRef : null;
  const shell = useQuietThreadShell(thread);
  const environment = useEnvironment(thread?.environmentId ?? null);
  const allowed = useEnvironmentScope(thread?.environmentId ?? null, AuthTerminalOperateScope);
  const canOperateChat = useEnvironmentScope(
    thread?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  const canAttach =
    !!shell &&
    !!environment?.serverConfig?.sshWorkspace &&
    allowed &&
    canOperateChat &&
    environment.connection.phase === "connected";
  const linked = useSshAttachment();
  const shared = linked?.origin.id === origin.id && linked.session.id === id ? linked : null;
  const close = useCloseAppModal();
  const active =
    status === "connected" &&
    !session.oneOff &&
    !workspace.prompts.some((prompt) => prompt.sessionId === id);
  const { container, surface, selected, failure, retry } = useSshTerminal(
    workspace,
    session,
    active,
  );
  const saved = catalog.hosts.find((item) => item.id === host.id);
  const search = async () => {
    const { history } = await client.request({ type: "history", sessionId: id });
    setOutput(plainSshOutput(history ?? ""));
  };
  const disconnect = async () => {
    if (
      !(await requestConfirmDialog(
        gt("Disconnect from {address}? Running commands in this terminal may stop.", {
          address: sshAddress(host),
        }),
        { variant: "destructive", confirmLabel: gt("Disconnect") },
      ))
    )
      return;
    takeSshControl(origin.id, id);
    await client.request({ type: "disconnect", sessionId: id });
  };
  const attach = async (targetThread: ScopedThreadRef) => {
    const targetShell = readThreadShell(targetThread);
    if (!targetShell || !active || !session.fingerprint) return;
    if (
      !(await requestConfirmDialog(
        gt(
          "Attach {address} from {origin} to “{thread}”? Each command or output read needs your approval. Typing in the terminal stops sharing.",
          { address: sshAddress(host), origin: origin.label, thread: targetShell.title },
        ),
        { confirmLabel: gt("Attach to chat") },
      ))
    )
      return;
    await attachSsh({
      thread: targetThread,
      ssh: client,
      agent: sshAgentFor(targetThread),
      session,
      origin,
      title: targetShell.title,
    });
    if (
      thread?.environmentId === targetThread.environmentId &&
      thread.threadId === targetThread.threadId
    )
      await close();
    else
      await navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(targetThread),
      });
  };
  const explain = async () => {
    if (!target || !surface.current) return;
    const excerpt = reviewedOutput(surface.current.getSelection());
    if (!excerpt.trim()) return;
    const ref = target.kind === "server" ? target.threadRef : target.draftId;
    const store = useComposerDraftStore.getState();
    const previous = store.getComposerDraft(ref)?.prompt ?? "";
    const prompt = gt("Explain this SSH terminal selection:");
    store.setPrompt(ref, [previous, prompt, excerpt].filter(Boolean).join("\n\n"));
    await close();
  };
  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col" aria-label={sshAddress(host)}>
      <div className="flex min-h-11 shrink-0 items-center gap-1 border-b px-2">
        <Button
          size="icon-sm"
          variant="ghost-muted"
          aria-label={gt("Connection details")}
          onClick={() => setDialog("details")}
        >
          <LockKeyholeIcon />
        </Button>
        <div
          className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-xs"
          dir="ltr"
        >
          {host.production && (
            <Badge variant="warning" size="sm">
              <T>Production</T>
            </Badge>
          )}{" "}
          {sshAddress(host)}
        </div>
        {active && !saved && (
          <Button size="xs" variant="outline" onClick={() => edit(host)}>
            <T>Save host</T>
          </Button>
        )}
        <Button
          variant="ghost-muted"
          size="icon-sm"
          aria-label={gt("Find in terminal")}
          onClick={() => void search().catch(reportSshError)}
        >
          <SearchIcon />
        </Button>
        <Menu>
          <MenuTrigger
            render={
              <Button size="icon-sm" variant="ghost-muted" aria-label={gt("Terminal actions")} />
            }
          >
            <EllipsisIcon />
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuItem
              disabled={!selected}
              onClick={() =>
                void writeTextToClipboard(surface.current?.getSelection() ?? "").catch(
                  reportSshError,
                )
              }
            >
              <T>Copy selection</T>
            </MenuItem>
            <MenuItem
              disabled={!active}
              onClick={() =>
                void surface.current
                  ?.pasteFromClipboard(readTextFromClipboard)
                  .catch(reportSshError)
              }
            >
              <T>Paste</T>
            </MenuItem>
            <MenuItem
              disabled={!selected || !target}
              onClick={() => void explain().catch(reportSshError)}
            >
              <T>Explain selection in chat</T>
            </MenuItem>
            <MenuSeparator />
            {shared ? (
              <MenuItem onClick={() => stopSshAttachment(shared)}>
                <T>Stop AI control</T>
              </MenuItem>
            ) : (
              <>
                {canAttach && thread && !linked && (
                  <MenuItem
                    disabled={!active || !session.fingerprint}
                    onClick={() => void attach(thread).catch(reportSshError)}
                  >
                    {gt("Attach to current chat")}
                  </MenuItem>
                )}
                <MenuItem
                  disabled={!active || !session.fingerprint || !!linked}
                  onClick={() => setDialog("thread")}
                >
                  {linked
                    ? gt("Stop sharing the other session first")
                    : canAttach
                      ? gt("Choose a thread")
                      : gt("Attach to chat")}
                </MenuItem>
              </>
            )}
            <MenuItem
              disabled={!active || !catalog.keys.length || !session.fingerprint}
              onClick={() => setDialog("install")}
            >
              <T>Install public key</T>
            </MenuItem>
            <MenuItem onClick={() => edit(saved ?? host)}>
              {saved ? gt("Edit host") : gt("Save host")}
            </MenuItem>
            <MenuItem onClick={() => setDialog("details")}>
              <T>Connection details</T>
            </MenuItem>
          </MenuPopup>
        </Menu>
        {status !== "exited" && (
          <Button
            variant="ghost-destructive"
            size="icon-sm"
            aria-label={gt("Disconnect")}
            onClick={() => void disconnect().catch(reportSshError)}
          >
            <PowerIcon />
          </Button>
        )}
      </div>
      {shared && (
        <div className="flex shrink-0 items-center gap-2 border-b bg-muted/40 px-3 py-1 text-xs">
          <span className="min-w-0 flex-1 truncate">
            <T>
              Attached to <Var>{shared.title}</Var>
            </T>
          </span>
          <Button size="xs" variant="outline" onClick={() => stopSshAttachment(shared)}>
            <T>Stop AI control</T>
          </Button>
        </div>
      )}
      {failure ? (
        <div role="alert" className="flex items-center justify-between gap-2 p-3 text-sm">
          <span className="wrap-anywhere">{failure}</span>
          <Button size="sm" onClick={retry}>
            <T>Try again</T>
          </Button>
        </div>
      ) : (
        status === "connecting" && (
          <div
            role="status"
            className="flex items-center gap-2 px-3 py-2 text-sm text-muted-foreground"
          >
            <Spinner />
            <T>Connecting…</T>
          </div>
        )
      )}
      {status === "connected" && session.kex && !isSshHybridExchange(session.kex) && (
        <div className="flex items-center gap-2 border-b bg-warning-surface px-3 py-2 text-xs text-warning-foreground">
          <TriangleAlertIcon className="size-4 shrink-0" />
          <T>This session uses classical key exchange without post-quantum protection.</T>
        </div>
      )}
      <div className="min-h-0 flex-1 bg-(--terminal-background) p-2" data-thread-terminal-drawer="">
        <div className="relative size-full overflow-hidden" ref={container} tabIndex={-1} />
      </div>
      {status === "exited" && (
        <div className="flex flex-wrap items-center gap-2 border-t p-3 text-sm">
          <span role="status" className="min-w-0 flex-1 break-words">
            {session.message ??
              (session.exitCode === undefined
                ? gt("Session ended")
                : gt("Session ended with code {code}", { code: session.exitCode }))}
          </span>
          <Button size="sm" variant="outline" onClick={() => edit(saved ?? host)}>
            <T>Edit host</T>
          </Button>
          <Button size="sm" onClick={reconnect}>
            <T>Reconnect</T>
          </Button>
        </div>
      )}
      {output !== undefined && (
        <SshSearchDialog output={output} close={() => setOutput(undefined)} />
      )}
      {dialog === "details" && (
        <SshInspector session={session} workspace={workspace} close={() => setDialog(undefined)} />
      )}
      {dialog === "thread" && (
        <SshThreadDialog
          close={() => setDialog(undefined)}
          select={(ref) => {
            setDialog(undefined);
            void attach(ref).catch(reportSshError);
          }}
        />
      )}
      {dialog === "install" && (
        <SshInstallDialog
          session={session}
          workspace={workspace}
          close={() => setDialog(undefined)}
        />
      )}
    </section>
  );
}
