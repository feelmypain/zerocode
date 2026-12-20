import { containsPrivateKey, type SshKey } from "@zerocode/contracts/ssh";
import { T, useGT, Var } from "gt-react";
import {
  CopyIcon,
  DownloadIcon,
  EllipsisIcon,
  KeyRoundIcon,
  PlusIcon,
  UploadIcon,
} from "lucide-react";
import { useId, useState } from "react";
import { requestConfirmDialog } from "../../confirmDialog";
import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";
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
import { Input } from "../ui/input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { SshFailure, SshField, SshSelect } from "./SshControls";
import { reportSshError, sshError, type SshWorkspace } from "./useSshWorkspace";

function downloadKey(name: string, content: string, suffix: string) {
  const url = URL.createObjectURL(new Blob([content], { type: "application/octet-stream" }));
  const link = document.createElement("a");
  link.download = `${name.replace(/[^a-zA-Z0-9._-]/g, "_")}${suffix}`;
  link.href = url;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function PublicKey({ identity }: { identity: SshKey }) {
  const gt = useGT();
  const copy = async () => {
    await writeTextToClipboard(identity.publicKey.trim());
    toastManager.add({ type: "success", title: gt("Public key copied") });
  };
  return (
    <div className="grid gap-2">
      <code className="select-text break-all text-xs text-muted-foreground" dir="ltr">
        {identity.fingerprint}
      </code>
      <div className="flex flex-wrap items-center gap-1">
        <Button variant="outline" size="sm" onClick={() => void copy().catch(reportSshError)}>
          <CopyIcon />
          <T>Copy public key</T>
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => downloadKey(identity.name, identity.publicKey.trim() + "\n", ".pub")}
        >
          <DownloadIcon />
          <T>Save .pub</T>
        </Button>
      </div>
    </div>
  );
}

type KeyOperation =
  | { kind: "generate" | "import"; replaces?: SshKey }
  | { kind: "rename" | "export"; identity: SshKey };

export function SshKeyDialog({
  workspace,
  operation,
  onClose,
}: {
  workspace: SshWorkspace;
  operation: KeyOperation;
  onClose: (created?: SshKey) => void;
}) {
  const gt = useGT();
  const formId = useId();
  const { capabilities } = workspace.catalog;
  const local = workspace.origin.environmentId === null;
  const { kind } = operation;
  const [algorithm, setAlgorithm] = useState(
    () =>
      capabilities.keyTypes.find((item) => /^(?:ssh-)?ed25519$/i.test(item)) ??
      capabilities.keyTypes[0] ??
      "",
  );
  const [format, setFormat] = useState<"openssh" | "ppk">("openssh");
  const [unencrypted, setUnencrypted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<SshKey>();
  const label =
    kind === "generate"
      ? gt("Generate key pair")
      : kind === "import"
        ? gt("Import private key")
        : kind === "rename"
          ? gt("Rename key")
          : gt("Export encrypted backup");
  const needsPassphrase = kind === "generate" || (kind === "import" && unencrypted);
  const importFile = kind === "import" && local;
  const backup = kind === "export" && local && operation.identity.exportable;
  const submit = async (form: HTMLFormElement) => {
    if (busy) return;
    const values = new FormData(form);
    const get = (field: string) => String(values.get(field) ?? "");
    const name = get("name").trim();
    if (
      kind !== "export" &&
      (!name || containsPrivateKey(name) || containsPrivateKey(get("comment")))
    ) {
      return setError(gt("Use a name and comment without sensitive information."));
    }
    const passphrase = get("passphrase");
    if (needsPassphrase && (!passphrase.trim() || passphrase !== get("confirm"))) {
      return setError(gt("Enter a nonempty passphrase and make sure both entries match."));
    }
    setError(null);
    setBusy(true);
    const applyKeyChange = async () => {
      if (kind === "rename") {
        await workspace.change({ type: "renameKey", id: operation.identity.id, name });
        onClose();
        return;
      }
      if (kind === "export") {
        if (!backup) return;
        const reply = await workspace.ssh.request({
          type: "exportKey",
          id: operation.identity.id,
          format,
          passphrase,
        });
        if (!reply.encryptedKey) throw new Error(gt("No encrypted backup was returned."));
        downloadKey(
          operation.identity.name,
          reply.encryptedKey,
          format === "ppk" ? ".ppk" : ".openssh",
        );
        onClose();
        return;
      }
      const file = values.get("file");
      const fromFile = file instanceof File && file.size > 0;
      if (fromFile && (file.size > 65536 || get("privateKey").trim()))
        throw new Error(gt("Choose one key file up to 64 KB or paste the key by itself."));
      if (kind === "import" && !importFile) return;
      const privateKey = fromFile ? await file.text() : get("privateKey");
      if (kind === "import" && !containsPrivateKey(privateKey))
        throw new Error(gt("Select or paste a supported private key."));
      const reply = await workspace.change(
        kind === "generate"
          ? {
              type: "generateKey",
              name,
              algorithm,
              passphrase,
              comment: get("comment").trim() || undefined,
            }
          : {
              type: "importKey",
              name,
              privateKey,
              passphrase: unencrypted ? "" : passphrase,
              ...(unencrypted ? { newPassphrase: passphrase } : {}),
            },
      );
      if (!reply.key) throw new Error(gt("Check the key list before retrying."));
      form.reset();
      setCreated(reply.key);
    };
    try {
      await applyKeyChange();
    } catch (cause) {
      const message = sshError(cause);
      setError(passphrase && message.includes(passphrase) ? sshError(null) : message);
    }
    setBusy(false);
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose(created);
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{created ? gt("Your key is ready") : label}</DialogTitle>
          <DialogDescription>
            {kind === "export"
              ? gt(
                  "Save a password-protected copy of {name} in a secure location. Anyone with this file and its passphrase can use the key.",
                  { name: operation.identity.name },
                )
              : local
                ? gt("Storage location: this computer.")
                : gt("The private key stays on {machine}. Only use a machine you trust.", {
                    machine: workspace.origin.label,
                  })}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {created ? (
            <div className="grid gap-4">
              <h3 className="break-all font-medium">
                {created.name} · {created.algorithm}
              </h3>
              <PublicKey identity={created} />
              <p className="text-sm text-muted-foreground">
                <T>
                  Paste the public key into your hosting provider’s SSH keys page, or choose Install
                  public key in a connected terminal.
                </T>
              </p>
              {"replaces" in operation && operation.replaces && (
                <Alert variant="info">
                  <AlertDescription>
                    <T>
                      Test the new key in a second session. Then update the saved hosts and remove
                      the old public key on each server.
                    </T>
                  </AlertDescription>
                </Alert>
              )}
            </div>
          ) : (
            <form
              id={formId}
              className="grid gap-4"
              autoComplete="off"
              onSubmit={(event) => {
                event.preventDefault();
                event.stopPropagation();
                void submit(event.currentTarget);
              }}
            >
              {kind !== "export" && (
                <SshField label={gt("Key name")}>
                  <Input
                    required
                    maxLength={256}
                    name="name"
                    placeholder={gt("Work laptop")}
                    defaultValue={
                      kind === "rename"
                        ? operation.identity.name
                        : "replaces" in operation && operation.replaces
                          ? gt("{name} replacement", { name: operation.replaces.name })
                          : ""
                    }
                  />
                </SshField>
              )}
              {importFile && (
                <>
                  <SshField
                    label={
                      capabilities.ppk ? gt("OpenSSH or PuTTY key file") : gt("OpenSSH key file")
                    }
                  >
                    <Input nativeInput type="file" name="file" />
                  </SshField>
                  <details>
                    <summary className="cursor-pointer text-sm">
                      <T>Paste private key instead</T>
                    </summary>
                    <div className="mt-2">
                      <Textarea
                        name="privateKey"
                        aria-label={gt("Private key")}
                        rows={4}
                        maxLength={65536}
                        autoComplete="off"
                        autoCapitalize="none"
                        spellCheck={false}
                      />
                    </div>
                  </details>
                  <label className="flex items-center gap-2 text-sm">
                    <Checkbox checked={unencrypted} onCheckedChange={setUnencrypted} />
                    <T>This key has no passphrase</T>
                  </label>
                </>
              )}
              {backup && (
                <SshField label={gt("Backup format")}>
                  <SshSelect<"openssh" | "ppk">
                    label={gt("Backup format")}
                    value={format}
                    onChange={setFormat}
                    items={[
                      { value: "openssh", label: "OpenSSH" },
                      ...(capabilities.ppk &&
                      "identity" in operation &&
                      !operation.identity.algorithm.startsWith("mldsa")
                        ? [{ value: "ppk" as const, label: gt("PuTTY PPK v3") }]
                        : []),
                    ]}
                  />
                </SshField>
              )}
              {kind !== "rename" && (
                <>
                  <SshField
                    label={needsPassphrase ? gt("New passphrase") : gt("Current passphrase")}
                  >
                    <Input
                      name="passphrase"
                      type="password"
                      maxLength={4096}
                      required
                      autoComplete="new-password"
                      spellCheck={false}
                    />
                  </SshField>
                  {needsPassphrase && (
                    <SshField label={gt("Confirm passphrase")}>
                      <Input
                        name="confirm"
                        type="password"
                        maxLength={4096}
                        required
                        autoComplete="new-password"
                      />
                    </SshField>
                  )}
                  {needsPassphrase && (
                    <p className="text-xs text-muted-foreground">
                      <T>
                        Store this passphrase safely. You need it to sign in, and ZeroCode cannot
                        recover it.
                      </T>
                    </p>
                  )}
                </>
              )}
              {kind === "generate" && (
                <details>
                  <summary className="cursor-pointer text-sm">
                    <T>Advanced</T> · {algorithm}
                  </summary>
                  <div className="mt-3 grid gap-3">
                    <SshField label={gt("Key algorithm")}>
                      <SshSelect
                        label={gt("Key algorithm")}
                        items={capabilities.keyTypes.map((value) => ({ value, label: value }))}
                        value={algorithm}
                        onChange={setAlgorithm}
                      />
                    </SshField>
                    <SshField label={gt("Public comment (optional)")}>
                      <Input name="comment" maxLength={256} />
                    </SshField>
                  </div>
                </details>
              )}
              <SshFailure message={error} />
            </form>
          )}
        </DialogPanel>
        <DialogFooter>
          {created ? (
            <Button onClick={() => onClose(created)}>
              <T>Done</T>
            </Button>
          ) : (
            <>
              <Button variant="outline" disabled={busy} onClick={() => onClose()}>
                <T>Cancel</T>
              </Button>
              <Button
                type="submit"
                form={formId}
                disabled={
                  busy ||
                  (kind === "generate" && !algorithm) ||
                  (kind === "export" && !backup) ||
                  (kind === "import" && !importFile)
                }
              >
                {busy && <Spinner />}
                {label}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

export function SshKeys({
  workspace,
  importOnOpen,
}: {
  workspace: SshWorkspace;
  importOnOpen: boolean;
}) {
  const gt = useGT();
  const { keys, capabilities, hosts } = workspace.catalog;
  const local = workspace.origin.environmentId === null;
  const [operation, setOperation] = useState<KeyOperation | undefined>(
    importOnOpen && local ? { kind: "import" } : undefined,
  );
  const [search, setSearch] = useState("");
  const remove = async (identity: SshKey) => {
    if (
      !(await requestConfirmDialog(
        gt(
          "Delete {name} from this machine? The public key remains authorized on any server where it was installed.",
          { name: identity.name },
        ),
        { variant: "destructive", confirmLabel: gt("Delete key") },
      ))
    )
      return;
    await workspace.change({ type: "deleteKey", id: identity.id });
  };
  const visible = keys.filter((identity) =>
    [identity.name, identity.fingerprint, identity.algorithm].some((value) =>
      value.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()),
    ),
  );
  return (
    <div className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both">
      <div className="mx-auto grid max-w-2xl gap-5 p-5 sm:p-8">
        {importOnOpen && !local && (
          <Alert variant="info">
            <AlertDescription>
              <T>Import key</T> · <T>Only available in the desktop app.</T>
            </AlertDescription>
          </Alert>
        )}
        <div>
          <h2 className="text-lg font-semibold">
            <T>SSH keys</T>
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            {local
              ? gt(
                  "Keep private keys on this computer. Share only the public key with your servers.",
                )
              : gt(
                  "Keys are stored on the selected machine. Generate a key there or select an existing one. Private keys cannot be transferred from this device.",
                )}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            disabled={!capabilities.keyTypes.length}
            onClick={() => setOperation({ kind: "generate" })}
          >
            <PlusIcon />
            <T>Generate key pair</T>
          </Button>
          {local && (
            <Button variant="outline" onClick={() => setOperation({ kind: "import" })}>
              <UploadIcon />
              <T>Import key</T>
            </Button>
          )}
        </div>
        {!capabilities.keyTypes.length && (
          <p className="text-sm text-muted-foreground">
            <T>Key generation is unavailable on this machine.</T>
          </p>
        )}
        {keys.length > 0 ? (
          <Input
            type="search"
            aria-label={gt("Search keys")}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder={gt("Search by name, type or fingerprint")}
          />
        ) : (
          <p className="border-t pt-5 text-sm text-muted-foreground">
            <T>No keys here yet. You can also sign in to a server with a password.</T>
          </p>
        )}
        {keys.length > 0 && !visible.length && (
          <p className="text-sm text-muted-foreground">
            <T>No keys match your search.</T>
          </p>
        )}
        {visible.map((identity) => {
          const usedBy = hosts.filter((host) => host.keyId === identity.id);
          return (
            <article className="grid min-w-0 gap-2 border-b pb-5" key={identity.id}>
              <div className="flex items-center gap-2">
                <KeyRoundIcon className="size-4 shrink-0 text-muted-foreground" />
                <h3 className="min-w-0 flex-1 truncate font-medium">{identity.name}</h3>
                <span className="text-xs text-muted-foreground">{identity.algorithm}</span>
                <Menu>
                  <MenuTrigger
                    render={
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        aria-label={gt("Manage {name}", { name: identity.name })}
                      />
                    }
                  >
                    <EllipsisIcon />
                  </MenuTrigger>
                  <MenuPopup align="end">
                    <MenuItem onClick={() => setOperation({ kind: "rename", identity })}>
                      <T>Rename key</T>
                    </MenuItem>
                    <MenuItem
                      disabled={!capabilities.keyTypes.length}
                      onClick={() => setOperation({ kind: "generate", replaces: identity })}
                    >
                      <T>Generate replacement</T>
                    </MenuItem>
                    {identity.exportable && local && (
                      <MenuItem onClick={() => setOperation({ kind: "export", identity })}>
                        <T>Export encrypted backup</T>
                      </MenuItem>
                    )}
                    <MenuItem
                      variant="destructive"
                      disabled={usedBy.length > 0}
                      onClick={() => void remove(identity).catch(reportSshError)}
                    >
                      <T>Delete key</T>
                    </MenuItem>
                  </MenuPopup>
                </Menu>
              </div>
              <PublicKey identity={identity} />
              {usedBy.length > 0 && (
                <div className="break-words text-xs text-muted-foreground">
                  <T>
                    Used by <Var>{usedBy.map((host) => host.label).join(", ")}</Var>. Update these
                    hosts before deleting this key.
                  </T>
                </div>
              )}
            </article>
          );
        })}
        {operation && (
          <SshKeyDialog
            workspace={workspace}
            operation={operation}
            onClose={() => setOperation(undefined)}
          />
        )}
      </div>
    </div>
  );
}
