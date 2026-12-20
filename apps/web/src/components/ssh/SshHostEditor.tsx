import {
  isSshHybridExchange,
  isSshHybridKey,
  type SshAgentRequest,
  type SshGroup,
  type SshHost,
} from "@zerocode/contracts/ssh";
import { T, useGT, useMessages, Var } from "gt-react";
import { ChevronRightIcon, KeyRoundIcon, PlusIcon, SearchIcon, TerminalIcon } from "lucide-react";
import { useState } from "react";
import { requestConfirmDialog } from "../../confirmDialog";
import { randomUUID } from "../../lib/utils";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { SshFailure, SshField, SshGroupDialog, SshSelect } from "./SshControls";
import { SshKeyDialog } from "./SshKeys";
import { checkSshHost, type HostDraft, resolveAddress, sshAddress } from "./sshWorkspace.logic";
import { sshError, type SshWorkspace } from "./useSshWorkspace";

type HostAction = "save" | "once" | "connect";
export type HostSubmit = (host: SshHost, action: HostAction, group?: SshGroup) => Promise<void>;

export function SshHostEditor({
  workspace,
  host,
  proposal,
  submit,
  onCancel,
}: {
  workspace: SshWorkspace;
  host?: SshHost | undefined;
  proposal?: SshAgentRequest;
  submit: HostSubmit;
  onCancel?: (() => void) | undefined;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const { catalog, origin } = workspace;
  const { capabilities, groups, keys } = catalog;
  const saved = host && catalog.hosts.some((item) => item.id === host.id);
  const onceOnly = proposal?.action === "connect";
  const [suggestedGroup] = useState(() =>
    proposal?.group
      ? (groups.find((group) => group.name === proposal.group) ?? {
          id: randomUUID(),
          name: proposal.group,
        })
      : undefined,
  );
  const newGroup =
    suggestedGroup && !groups.some((group) => group.id === suggestedGroup.id)
      ? suggestedGroup
      : undefined;
  const availableGroups = newGroup ? [...groups, newGroup] : groups;
  const [draft, setDraft] = useState<HostDraft>(() =>
    host
      ? { ...host, port: String(host.port) }
      : {
          id: randomUUID(),
          hostname: proposal?.host ?? "",
          username: proposal?.username ?? "",
          port: String(proposal?.port ?? 22),
          label: proposal?.label ?? "",
          groupId: suggestedGroup?.id,
          policy: "auto",
          auth: "password",
        },
  );
  const [keyAction, setKeyAction] = useState<"generate" | "import">();
  const [addingGroup, setAddingGroup] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [discovering, setDiscovering] = useState(false);
  const [suggestions, setSuggestions] = useState<readonly string[]>();
  const patch = (fields: Partial<HostDraft>) => {
    setDraft((previous) => ({ ...previous, ...fields }));
    setError(null);
  };
  const action = async (mode: HostAction) => {
    if (busy) return;
    const target = checkSshHost(draft, { ...catalog, groups: availableGroups }, resolve);
    if (typeof target === "string") return setError(target);
    if (
      saved &&
      mode !== "once" &&
      !(await requestConfirmDialog(
        gt("Update {label} to use {address} and the selected sign-in and security settings?", {
          label: host.label,
          address: sshAddress(target),
        }),
        { confirmLabel: gt("Update host") },
      ))
    )
      return;
    setBusy(true);
    setError(null);
    try {
      await submit(target, mode, newGroup?.id === target.groupId ? newGroup : undefined);
    } catch (cause) {
      setError(sshError(cause));
    }
    setBusy(false);
  };
  const discover = async () => {
    setDiscovering(true);
    try {
      const result = await workspace.ssh.request({ type: "discover" });
      setSuggestions(result.discovered ?? []);
    } catch (cause) {
      setError(sshError(cause));
    }
    setDiscovering(false);
  };
  const forget = async () => {
    if (
      !host ||
      !(await requestConfirmDialog(
        gt(
          "Remove the saved identity for {hostname} on port {port}? Close its sessions first. Verify the replacement fingerprint with your administrator before connecting.",
          { hostname: host.hostname, port: host.port },
        ),
        { variant: "destructive", confirmLabel: gt("Remove trusted identity") },
      ))
    )
      return;
    try {
      await workspace.ssh.request({
        type: "forgetTrust",
        hostname: host.hostname,
        port: host.port,
      });
      toastManager.add({ type: "success", title: gt("Trusted identity removed") });
    } catch (cause) {
      setError(sshError(cause));
    }
  };
  const hasHybrid = capabilities.kex.some(isSshHybridExchange);
  const supportsStrict = hasHybrid && capabilities.keyTypes.some(isSshHybridKey);
  const policies = [
    { value: "auto" as const, label: gt("Automatic") },
    {
      value: "require-pq" as const,
      label: gt("Require post-quantum exchange"),
      disabled: !hasHybrid,
    },
    { value: "strict-hybrid" as const, label: gt("Strict hybrid"), disabled: !supportsStrict },
    {
      value: "custom" as const,
      label: gt("Custom"),
      disabled: !capabilities.kex.length && !capabilities.ciphers.length,
    },
  ].filter((item) => !item.disabled || item.value === draft.policy);
  const selectedKey = keys.find((key) => key.id === draft.keyId);
  const customOptions = (list: readonly string[], current?: string) => [
    { value: "", label: gt("Automatic") },
    ...(current && !list.includes(current)
      ? [{ value: current, label: gt("{name} (unavailable)", { name: current }), disabled: true }]
      : []),
    ...list.map((value) => ({ value, label: value })),
  ];
  const defaultAction = onceOnly ? "once" : saved || proposal ? "save" : "connect";
  return (
    <>
      <form
        className="grid min-w-0 gap-3"
        autoComplete="off"
        onSubmit={(event) => {
          event.preventDefault();
          event.stopPropagation();
          void action(defaultAction);
        }}
      >
        {!proposal && (
          <div className="mb-1">
            <h2 className="text-lg font-semibold">
              {saved ? gt("Edit host") : host ? gt("Save host") : gt("Connect over SSH")}
            </h2>
            <p className="mt-1 text-sm text-muted-foreground">
              <T>Open a terminal on a server. You don’t need to install ZeroCode there.</T>
            </p>
          </div>
        )}
        <div className="grid gap-1">
          <SshField label={gt("Server address")}>
            <Input
              autoCapitalize="none"
              spellCheck={false}
              dir="ltr"
              maxLength={1024}
              placeholder="sam@example.com:22"
              value={draft.hostname}
              onChange={(event) => patch({ hostname: event.target.value })}
              onBlur={() => setDraft(resolveAddress)}
            />
          </SshField>
          {!saved && (
            <div className="flex flex-wrap items-center justify-between gap-1">
              <span className="text-xs text-muted-foreground">
                <T>Paste a hostname, IP address or SSH command.</T>
              </span>
              <Button
                size="xs"
                variant="ghost-muted"
                disabled={discovering}
                onClick={() => (suggestions ? setSuggestions(undefined) : void discover())}
              >
                {discovering ? <Spinner /> : <SearchIcon />}
                {suggestions ? gt("Hide suggestions") : gt("Find SSH hosts")}
              </Button>
            </div>
          )}
          {suggestions && (
            <div className="grid max-h-36 gap-1 overflow-y-auto rounded-lg border p-2 text-xs">
              {!suggestions.length ? (
                <p className="text-muted-foreground">
                  <T>No usable hosts found in this machine’s SSH configuration.</T>
                </p>
              ) : (
                suggestions.map((value) => (
                  <Button
                    key={value}
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      setDraft(resolveAddress({ ...draft, hostname: value }));
                      setSuggestions(undefined);
                    }}
                  >
                    <span dir="ltr" className="truncate font-mono">
                      {value}
                    </span>
                  </Button>
                ))
              )}
            </div>
          )}
        </div>
        <div className="grid grid-cols-[minmax(0,1fr)_6rem] gap-3">
          <SshField label={gt("Username")}>
            <Input
              dir="ltr"
              placeholder="sam"
              spellCheck={false}
              autoCapitalize="none"
              maxLength={256}
              value={draft.username}
              onChange={(event) => patch({ username: event.target.value })}
            />
          </SshField>
          <SshField label={gt("Port")}>
            <Input
              dir="ltr"
              inputMode="numeric"
              maxLength={5}
              value={draft.port}
              placeholder="22"
              onChange={(event) => patch({ port: event.target.value })}
            />
          </SshField>
        </div>
        <div className="grid gap-2">
          <SshField label={gt("Sign in with")}>
            <SshSelect<SshHost["auth"]>
              label={gt("Sign in with")}
              value={draft.auth}
              onChange={(auth) => patch({ auth })}
              items={[
                { value: "password", label: gt("Ask for password when connecting") },
                { value: "key", label: gt("SSH key") },
                ...(capabilities.agent || draft.auth === "auto"
                  ? [
                      {
                        value: "auto" as const,
                        label: gt("System SSH agent"),
                        disabled: !capabilities.agent,
                      },
                    ]
                  : []),
              ]}
            />
          </SshField>
          {draft.auth === "key" && keys.length > 0 && (
            <SshSelect
              label={gt("SSH key")}
              value={selectedKey?.id ?? ""}
              items={[
                { value: "", label: gt("Choose a key") },
                ...keys.map((key) => ({ value: key.id, label: `${key.name} · ${key.algorithm}` })),
              ]}
              onChange={(keyId) => patch({ keyId })}
            />
          )}
          {draft.auth === "key" && selectedKey && (
            <code className="break-all text-xs text-muted-foreground" dir="ltr">
              {selectedKey.fingerprint}
            </code>
          )}
          <div className="flex flex-wrap items-center gap-1">
            {capabilities.keyTypes.length > 0 && (
              <Button size="sm" variant="ghost-muted" onClick={() => setKeyAction("generate")}>
                <KeyRoundIcon />
                <T>Generate key pair</T>
              </Button>
            )}
            {origin.environmentId === null && (
              <Button size="sm" variant="ghost-muted" onClick={() => setKeyAction("import")}>
                <T>Import key</T>
              </Button>
            )}
          </div>
          <p className="text-xs text-muted-foreground">
            {origin.environmentId === null
              ? gt("Passwords are requested after the server identity check and are never saved.")
              : gt(
                  "The selected ZeroCode machine opens this connection and handles your credentials. Only continue if you trust it.",
                )}
          </p>
        </div>
        {!onceOnly && (
          <>
            <div className="grid gap-3 border-t pt-4 sm:grid-cols-2">
              <SshField label={gt("Host name (optional)")}>
                <Input
                  maxLength={256}
                  value={draft.label}
                  placeholder={gt("My server")}
                  onChange={(event) => patch({ label: event.target.value })}
                />
              </SshField>
              <div className="flex min-w-0 items-end gap-1">
                <div className="min-w-0 flex-1">
                  <SshField label={gt("Group")}>
                    <SshSelect
                      label={gt("Group")}
                      value={draft.groupId ?? ""}
                      items={[
                        { value: "", label: gt("Ungrouped") },
                        ...availableGroups.map((group) => ({
                          value: group.id,
                          label:
                            newGroup === group
                              ? gt("Create {name}", { name: group.name })
                              : group.name,
                        })),
                      ]}
                      onChange={(groupId) => patch({ groupId: groupId || undefined })}
                    />
                  </SshField>
                </div>
                <Button
                  variant="outline"
                  aria-label={gt("New group")}
                  size="icon"
                  onClick={() => setAddingGroup(true)}
                >
                  <PlusIcon />
                </Button>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-4 text-sm">
              <label className="flex items-center gap-2">
                <Checkbox
                  checked={!!draft.favorite}
                  onCheckedChange={(favorite) => patch({ favorite })}
                />
                <T>Favorite</T>
              </label>
              <label className="flex items-center gap-2">
                <Checkbox
                  checked={!!draft.production}
                  onCheckedChange={(production) => patch({ production })}
                />
                <T>Production</T>
              </label>
            </div>
          </>
        )}
        <details
          className="group border-y py-3"
          open={host?.policy !== undefined && host.policy !== "auto" ? true : undefined}
        >
          <summary className="flex cursor-pointer items-center gap-2 text-sm font-medium">
            <ChevronRightIcon className="size-4 group-open:rotate-90" />
            {onceOnly ? gt("Connection security") : gt("Security and notes")}
            <span className="ms-auto truncate text-xs font-normal text-muted-foreground">
              {policies.find((item) => item.value === draft.policy)?.label}
            </span>
          </summary>
          <div className="mt-4 grid gap-3">
            <SshField label={gt("Security policy")}>
              <SshSelect
                label={gt("Security policy")}
                value={draft.policy}
                items={policies}
                onChange={(policy) => patch({ policy })}
              />
            </SshField>
            <p className="text-xs text-muted-foreground">
              {draft.policy === "auto"
                ? gt(
                    "Prefer hybrid exchange where available. Classical exchange is allowed with a warning.",
                  )
                : draft.policy === "require-pq"
                  ? gt("Stop before signing in if the server cannot negotiate hybrid exchange.")
                  : draft.policy === "strict-hybrid"
                    ? gt(
                        "Require hybrid exchange plus verified hybrid server and user authentication.",
                      )
                    : gt(
                        "Restrict the negotiated key exchange or session cipher. Choose a sign-in key above to restrict user authentication.",
                      )}
            </p>
            {!supportsStrict && (
              <p className="text-xs text-muted-foreground">
                {hasHybrid
                  ? gt("This SSH client cannot verify strict hybrid authentication.")
                  : gt("This SSH client does not support hybrid exchange.")}
              </p>
            )}
            {draft.policy === "custom" && (
              <>
                <SshField label={gt("Key exchange")}>
                  <SshSelect
                    label={gt("Key exchange")}
                    value={draft.kex ?? ""}
                    items={customOptions(capabilities.kex, draft.kex)}
                    onChange={(kex) => patch({ kex: kex || undefined })}
                  />
                </SshField>
                <SshField label={gt("Session cipher")}>
                  <SshSelect
                    label={gt("Session cipher")}
                    value={draft.cipher ?? ""}
                    items={customOptions(capabilities.ciphers, draft.cipher)}
                    onChange={(cipher) => patch({ cipher: cipher || undefined })}
                  />
                </SshField>
              </>
            )}
            {!onceOnly && (
              <SshField label={gt("Notes")}>
                <Textarea
                  maxLength={4096}
                  rows={2}
                  placeholder={gt("Keep passwords and other secrets out of notes.")}
                  value={draft.notes ?? ""}
                  onChange={(event) => patch({ notes: event.target.value })}
                />
              </SshField>
            )}
            {host && (
              <div className="flex flex-wrap items-center justify-between gap-1 text-xs text-muted-foreground">
                <span>
                  <T>
                    Server identity for <Var>{host.hostname}</Var>
                  </T>
                </span>
                <Button variant="ghost-destructive" size="sm" onClick={() => void forget()}>
                  <T>Reset trust</T>
                </Button>
              </div>
            )}
          </div>
        </details>
        <div
          className={
            proposal ? "grid gap-3" : "sticky bottom-0 z-10 grid gap-3 bg-background pt-2 pb-4"
          }
        >
          <SshFailure message={error} />
          <div className="flex flex-wrap items-center justify-end gap-2">
            {onCancel && (
              <Button variant="ghost" disabled={busy} onClick={onCancel}>
                <T>Cancel</T>
              </Button>
            )}
            {!proposal && !saved && (
              <Button variant="ghost" disabled={busy} onClick={() => void action("once")}>
                <TerminalIcon />
                <T>Connect once</T>
              </Button>
            )}
            {!onceOnly && (
              <Button
                variant="outline"
                disabled={busy}
                onClick={() => void action(defaultAction === "save" ? "connect" : "save")}
              >
                {defaultAction === "save" ? gt("Save and connect") : gt("Save host")}
              </Button>
            )}
            <Button type="submit" disabled={busy}>
              {busy && <Spinner />}
              {onceOnly
                ? proposal?.command
                  ? gt("Connect and run once")
                  : gt("Connect once")
                : saved
                  ? gt("Save changes")
                  : proposal
                    ? gt("Save host")
                    : gt("Save and connect")}
            </Button>
          </div>
        </div>
      </form>
      {addingGroup && (
        <SshGroupDialog
          workspace={workspace}
          onClose={(group) => {
            if (group) patch({ groupId: group.id });
            setAddingGroup(false);
          }}
        />
      )}
      {keyAction && (
        <SshKeyDialog
          workspace={workspace}
          operation={{ kind: keyAction }}
          onClose={(key) => {
            if (key) patch({ auth: "key", keyId: key.id });
            setKeyAction(undefined);
          }}
        />
      )}
    </>
  );
}
