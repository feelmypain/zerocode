import { useNavigate } from "@tanstack/react-router";
import type { SshAgentClient } from "@zerocode/client-runtime/ssh";
import type { ScopedThreadRef } from "@zerocode/contracts";
import type { SshAgentRequest } from "@zerocode/contracts/ssh";
import { T, useGT, Var } from "gt-react";
import { useState } from "react";
import { useQuietThreadShell } from "../../state/entities";
import { Alert, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Spinner } from "../ui/spinner";
import { SshFailure, SshOriginPicker } from "./SshControls";
import { SshHostEditor, type HostSubmit } from "./SshHostEditor";
import {
  acceptsSshRequest,
  approveLiveSshAction,
  assertSshTarget,
  reviewedOutput,
  validSshCommand,
  type SshAttachment,
} from "./sshApproval";
import { currentSshAttachment, stopSshAttachment, useSshAttachment } from "./sshAttachment";
import { sshAddress } from "./sshWorkspace.logic";
import {
  reportSshError,
  sshError,
  useSshOrigins,
  useSshWorkspace,
  type SshOrigin,
} from "./useSshWorkspace";

type ReviewProps = {
  thread: ScopedThreadRef;
  agent: SshAgentClient;
  request: SshAgentRequest;
  close: () => void;
};

export default function SshReviewDialog(props: ReviewProps) {
  const gt = useGT();
  const { thread, request, close, agent } = props;
  const linked = useSshAttachment();
  const shell = useQuietThreadShell(thread);
  const isSetup = request.action === "profile" || request.action === "connect";
  const allowed =
    linked &&
    linked.thread.environmentId === thread.environmentId &&
    acceptsSshRequest(linked, request);
  const commandRequired =
    request.action === "execute" || (request.action === "connect" && request.mode === "once");
  const validCommand = commandRequired
    ? validSshCommand(request.command)
    : request.command === undefined;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            {request.action === "profile"
              ? gt("Review SSH host")
              : request.action === "connect"
                ? gt("Review SSH connection")
                : gt("Review SSH action")}
          </DialogTitle>
          <DialogDescription>
            <T>
              Requested by the agent in <Var>{shell?.title ?? gt("this chat")}</Var>
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="grid gap-4 text-sm">
            {request.reason && (
              <p className="break-words text-muted-foreground" dir="auto">
                {request.reason}
              </p>
            )}
            {validCommand && request.command && (
              <div className="grid gap-1">
                <h3 className="font-medium">
                  <T>Exact command</T>
                </h3>
                <pre
                  dir="ltr"
                  className="max-h-44 select-text overflow-auto whitespace-pre-wrap break-all rounded-lg bg-muted p-3 font-mono text-xs"
                >
                  {request.command}
                </pre>
              </div>
            )}
            {!validCommand ? (
              <SshFailure
                message={gt(
                  "This command contains hidden characters, private information or multiple lines.",
                )}
              />
            ) : isSetup ? (
              <SshSetup {...props} />
            ) : allowed ? (
              <LiveReview {...props} link={linked} />
            ) : (
              <SshFailure message={gt("This SSH session is no longer shared on this device.")} />
            )}
          </div>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button
            variant="ghost"
            onClick={() => void agent.decline(request).then(close).catch(reportSshError)}
          >
            <T>Decline request</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function SshSetup(props: ReviewProps) {
  const gt = useGT();
  const { origins, active, setPicked } = useSshOrigins(props.request.origin);
  return (
    <>
      <SshOriginPicker origins={origins} active={active} pick={setPicked} />
      <p className="text-xs text-muted-foreground">
        {props.request.action === "profile"
          ? gt(
              "The agent receives only the saved name and profile ID. Attaching a terminal requires separate approval.",
            )
          : gt("The agent receives connection status only. Terminal output stays private.")}
      </p>
      {!active || active.unavailable ? (
        <SshFailure
          message={active?.unavailable ?? gt("Select an available machine to continue.")}
        />
      ) : (
        <Proposal key={active.id} {...props} origin={active} />
      )}
    </>
  );
}

function Proposal({ origin, request, agent, close }: ReviewProps & { origin: SshOrigin }) {
  const gt = useGT();
  const workspace = useSshWorkspace(origin);
  const navigate = useNavigate();
  if (workspace.failure)
    return (
      <>
        <SshFailure message={workspace.failure} />
        <Button onClick={workspace.retry}>
          <T>Try again</T>
        </Button>
      </>
    );
  const { catalog } = workspace;
  if (!catalog) return <Spinner />;
  const matches =
    request.action === "connect"
      ? catalog.hosts.filter((host) => host.id === request.host || host.label === request.host)
      : [];
  if (matches.length > 1)
    return (
      <SshFailure
        message={gt("Multiple hosts match this name. Ask the agent to use an exact saved host ID.")}
      />
    );
  if (
    request.action === "connect" &&
    !matches.length &&
    request.host &&
    /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(request.host)
  )
    return (
      <SshFailure
        message={gt("That saved host is unavailable here. Choose the machine where it was saved.")}
      />
    );
  const submit: HostSubmit = async (host, action, group) => {
    await agent.claim(request);
    let saved = false;
    let sessionId: string | undefined;
    const profile = gt("Saved SSH host {id} ({label}). No terminal access granted.", {
      id: host.id,
      label: host.label === host.hostname ? gt("Host") : host.label,
    });
    try {
      if (action !== "once") {
        if (group) await workspace.change({ type: "saveGroup", group });
        await workspace.change({ type: "saveHost", host });
        saved = true;
      }
      if (action !== "save") {
        const session = await workspace.connect(
          host,
          request.action === "connect" && request.mode === "once" ? request.command : undefined,
        );
        sessionId = session.id;
      }
    } catch (cause) {
      await agent
        .complete(request, {
          message: saved ? profile : gt("The requested SSH action was not completed."),
        })
        .catch(reportSshError);
      reportSshError(cause);
      close();
      return;
    }
    await agent
      .complete(request, {
        message: saved
          ? profile
          : gt("SSH connection requested. No output shared. Command success is unknown."),
      })
      .catch(reportSshError);
    close();
    if (sessionId) await navigate({ to: "/ssh", search: { via: origin.id, session: sessionId } });
  };
  return (
    <SshHostEditor
      workspace={{ ...workspace, catalog }}
      host={matches[0]}
      proposal={request}
      submit={submit}
    />
  );
}

function LiveReview({ request, link, close }: ReviewProps & { link: SshAttachment }) {
  const gt = useGT();
  const [preview, setPreview] = useState<string>();
  const [safe, setSafe] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const current = () => currentSshAttachment(link);
  const run = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      if (request.action === "read" && preview === undefined) {
        await assertSshTarget(link, request, current);
        const { history } = await link.ssh.request({
          type: "history",
          sessionId: link.session.id,
        });
        if (current()) setPreview(reviewedOutput(history ?? ""));
      } else {
        await approveLiveSshAction(link, request, current, preview);
        close();
      }
    } catch (cause) {
      setError(sshError(cause));
    }
    setBusy(false);
  };
  const labels = {
    execute: gt("Send command"),
    interrupt: gt("Send interrupt"),
    disconnect: gt("Disconnect"),
    status: gt("Share connection status"),
    read: preview === undefined ? gt("Preview output") : gt("Share this excerpt"),
    connect: gt("Connect"),
    profile: gt("Save host"),
  };
  return (
    <>
      <div className="grid gap-1">
        <span className="break-words">
          {link.origin.label} → <bdi dir="ltr">{sshAddress(link.session.host)}</bdi>
        </span>
        <code className="select-text break-all text-xs text-muted-foreground" dir="ltr">
          {link.session.fingerprint}
        </code>
      </div>
      {request.action === "execute" && (
        <label className="flex items-start gap-2">
          <Checkbox checked={safe} onCheckedChange={setSafe} />
          <T>
            I checked the terminal. It is at an empty shell prompt, ready for this command and
            Enter.
          </T>
        </label>
      )}
      {request.action === "read" ? (
        <>
          <p className="text-muted-foreground">
            <T>
              Review up to 4,096 recent characters. Only this preview will be shared. Decline if it
              contains secrets.
            </T>
          </p>
          {preview !== undefined && (
            <pre
              dir="ltr"
              className="max-h-64 select-text overflow-auto whitespace-pre-wrap break-all rounded-lg bg-muted p-3 text-xs"
            >
              {preview || gt("No output")}
            </pre>
          )}
        </>
      ) : (
        <Alert variant={request.action === "status" ? "info" : "warning"}>
          <AlertDescription>
            {request.action === "disconnect"
              ? gt("This closes the shared SSH session. Running commands may stop.")
              : request.action === "interrupt"
                ? gt("Send Ctrl+C to the current process. The terminal stays open.")
                : request.action === "execute"
                  ? gt(
                      "The command runs in the current shell. Only delivery status is shared, without terminal output.",
                    )
                  : gt("Only the connection status will be shared.")}
          </AlertDescription>
        </Alert>
      )}
      <SshFailure message={error} />
      <div className="flex flex-wrap justify-end gap-2">
        <Button
          variant="outline"
          onClick={() => {
            stopSshAttachment(link);
            close();
          }}
        >
          <T>Stop AI control</T>
        </Button>
        <Button
          disabled={busy || (request.action === "execute" && !safe)}
          onClick={() => void run()}
        >
          {busy && <Spinner />}
          {labels[request.action]}
        </Button>
      </div>
    </>
  );
}
