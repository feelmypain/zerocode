import {
  AuthOrchestrationOperateScope,
  AuthTerminalOperateScope,
  type ScopedThreadRef,
} from "@zerocode/contracts";
import type { SshSession } from "@zerocode/contracts/ssh";
import { T, useGT } from "gt-react";
import { useState } from "react";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentsWithScope } from "../../state/session";
import { ThreadLinkPicker } from "../ThreadLinkPicker";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { toastManager } from "../ui/toast";
import { SshField, SshSelect } from "./SshControls";
import { takeSshControl } from "./sshAttachment";
import { sshAddress } from "./sshWorkspace.logic";
import { reportSshError, useSshTransport, type SshWorkspace } from "./useSshWorkspace";

interface SessionProps {
  workspace: SshWorkspace;
  session: SshSession;
  close: () => void;
}

export function SshThreadDialog({
  select,
  close,
}: {
  select: (thread: ScopedThreadRef) => void;
  close: () => void;
}) {
  const gt = useGT();
  const { environments } = useEnvironments();
  const chat = useEnvironmentsWithScope(environments, AuthOrchestrationOperateScope);
  const ssh = useEnvironmentsWithScope(environments, AuthTerminalOperateScope);
  const available = environments.filter(
    (item) =>
      item.connection.phase === "connected" &&
      item.serverConfig?.sshWorkspace &&
      chat.has(item.environmentId) &&
      ssh.has(item.environmentId),
  );
  const [picked, setPicked] = useState(available[0]?.environmentId);
  const active = available.find((item) => item.environmentId === picked);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{gt("Attach to chat")}</DialogTitle>
          <DialogDescription>{gt("Choose a thread")}</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="grid gap-3">
            {available.length > 0 && (
              <SshSelect
                label={gt("Environment")}
                value={picked ?? ""}
                items={available.map((item) => ({ label: item.label, value: item.environmentId }))}
                onChange={(value) => {
                  if (value) setPicked(value);
                }}
              />
            )}
            {active ? (
              <ThreadLinkPicker
                key={active.environmentId}
                environmentId={active.environmentId}
                pending={false}
                isLinked={() => false}
                onSelect={(threadId) => select({ environmentId: active.environmentId, threadId })}
              />
            ) : (
              <p className="text-sm text-muted-foreground">
                {gt("Open SSH from a connected chat to attach")}
              </p>
            )}
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}

export function SshInspector({ workspace, session, close }: SessionProps) {
  const gt = useGT();
  const transport = useSshTransport(workspace.origin);
  const { host } = session;
  const key = workspace.catalog.keys.find((item) => item.id === host.keyId);
  const rows = [
    [gt("Connection origin"), workspace.origin.label],
    [gt("Client to ZeroCode"), transport],
    [gt("SSH client"), workspace.catalog.capabilities.version],
    [gt("Key exchange"), session.kex],
    [gt("Server key"), session.hostKey],
    [gt("Server fingerprint"), session.fingerprint],
    [
      gt("Sign-in preference"),
      host.auth === "key"
        ? key?.algorithm
        : host.auth === "password"
          ? gt("Password")
          : gt("System SSH agent"),
    ],
    [gt("Session cipher"), session.cipher],
  ];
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
            <T>Connection details</T>
          </DialogTitle>
          <DialogDescription>
            <bdi dir="ltr">{sshAddress(host)}</bdi>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <dl className="divide-y text-sm">
            {rows.map(([name, value]) => (
              <div key={name} className="grid gap-1 py-2 sm:grid-cols-[9rem_minmax(0,1fr)]">
                <dt className="text-muted-foreground">{name}</dt>
                <dd dir="auto" className="select-text break-all font-mono text-xs">
                  {value || gt("Unknown")}
                </dd>
              </div>
            ))}
          </dl>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" onClick={close}>
            <T>Done</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

export function SshInstallDialog({ workspace, session, close }: SessionProps) {
  const gt = useGT();
  const { keys } = workspace.catalog;
  const [keyId, setKeyId] = useState(keys[0]?.id ?? "");
  const key = keys.find((item) => item.id === keyId);
  const install = async () => {
    if (!key) return;
    takeSshControl(workspace.origin.id, session.id);
    close();
    toastManager.add({
      type: "info",
      title: gt("Installing public key and testing a second login…"),
    });
    await workspace.ssh.request({ type: "installKey", sessionId: session.id, keyId: key.id });
    toastManager.add({
      type: "success",
      title: gt("{name} installed and sign-in verified", { name: key.name }),
      description: gt("Update the saved host to use this key for future connections."),
    });
  };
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
            <T>Install public key</T>
          </DialogTitle>
          <DialogDescription>
            {workspace.origin.label} → <bdi dir="ltr">{sshAddress(session.host)}</bdi>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="grid gap-3 text-sm">
            <SshField label={gt("Public key")}>
              <SshSelect
                label={gt("Public key")}
                value={keyId}
                onChange={setKeyId}
                items={keys.map((item) => ({ value: item.id, label: item.name }))}
              />
            </SshField>
            <code className="select-text break-all text-xs" dir="ltr">
              {key?.fingerprint}
            </code>
            <p>
              <T>
                Allow this key to sign in to the account above. ZeroCode will add it to
                authorized_keys on a Unix-like server and test a second login with only this key.
              </T>
            </p>
            <p className="text-muted-foreground">
              <T>
                Keep this session open. For a managed server, add the public key in your hosting
                panel instead.
              </T>
            </p>
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" onClick={close}>
            <T>Cancel</T>
          </Button>
          <Button
            disabled={!key || session.status !== "connected"}
            onClick={() => void install().catch(reportSshError)}
          >
            <T>Install and verify</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

export function SshSearchDialog({ output, close }: { output: string; close: () => void }) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const lines = output.split("\n");
  const needle = query.toLocaleLowerCase();
  const matches = lines.filter((line) => line.toLocaleLowerCase().includes(needle));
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
            <T>Find in terminal</T>
          </DialogTitle>
          <DialogDescription>
            <T>Search the most recent output captured when you opened this view.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="grid gap-2">
            <Input
              type="search"
              aria-label={gt("Search terminal output")}
              placeholder={gt("Find text")}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            <span role="status" className="text-xs text-muted-foreground">
              {gt("Matching lines: {count}", { count: matches.length })}
            </span>
            <pre
              className="max-h-80 select-text overflow-auto rounded-lg bg-muted p-3 font-mono text-xs"
              dir="ltr"
            >
              {matches.slice(-200).join("\n")}
            </pre>
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
