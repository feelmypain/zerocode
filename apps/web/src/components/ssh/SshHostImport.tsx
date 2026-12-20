import type { SshImportPreview } from "@zerocode/contracts/ssh";
import { createSshHostReader } from "@zerocode/shared/sshHostFile";
import { reviewSshHosts } from "@zerocode/shared/sshHostImport";
import { useGT } from "gt-react";
import { AppWindowIcon, FileUpIcon, ImportIcon, SearchIcon } from "lucide-react";
import { useRef, useState } from "react";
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
import { toastManager } from "../ui/toast";
import { SshFailure, SshField } from "./SshControls";
import { sshError, type SshWorkspace } from "./useSshWorkspace";

type Props = { workspace: SshWorkspace; onImported: () => void };

export function SshHostImport({ workspace, onImported }: Props) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  if (!workspace.catalog.capabilities.hostImport) return null;
  return (
    <>
      <Button size="sm" variant="ghost-muted" onClick={() => setOpen(true)}>
        <ImportIcon />
        {gt("Import hosts")}
      </Button>
      {open && (
        <ImportDialog workspace={workspace} onImported={onImported} close={() => setOpen(false)} />
      )}
    </>
  );
}

async function readFiles(files: File[]) {
  const reader = createSshHostReader();
  for (const file of files) {
    if (file.size > reader.remaining) reader.truncate();
    else reader.read(new Uint8Array(await file.arrayBuffer()), file.name);
  }
  return reader.preview();
}

function ImportDialog({ workspace, onImported, close }: Props & { close: () => void }) {
  const gt = useGT();
  const picker = useRef<HTMLInputElement>(null);
  const [preview, setPreview] = useState<SshImportPreview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [username, setUsername] = useState("");
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(30);
  const [excluded, setExcluded] = useState<ReadonlySet<number>>(new Set());
  const hosts = preview?.hosts ?? [];
  const { rows, selected, needsUsername, toggle } = reviewSshHosts(
    workspace.catalog.hosts,
    hosts,
    username,
    excluded,
    query,
  );
  const load = async (source: File[] | "scanHosts" | "scanTermius") => {
    setBusy(true);
    setError(null);
    setPreview(undefined);
    try {
      if (Array.isArray(source)) setPreview(await readFiles(source));
      else setPreview((await workspace.ssh.request({ type: source })).preview);
      setExcluded(new Set());
      setQuery("");
      setLimit(30);
      setUsername("");
    } catch (cause) {
      if (Array.isArray(source))
        setError(gt("Could not read the file. Choose a different export."));
      else setError(sshError(cause));
    }
    setBusy(false);
  };
  const save = async () => {
    if (busy || !selected.length) return;
    setBusy(true);
    setError(null);
    try {
      const reply = await workspace.change({ type: "importHosts", hosts: selected });
      toastManager.add({
        type: "success",
        title: gt("{count, plural, one {Imported # host} other {Imported # hosts}}", {
          count: reply.imported ?? selected.length,
        }),
      });
      onImported();
      close();
    } catch (cause) {
      setError(sshError(cause));
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            {gt("Import hosts")} · {workspace.origin.label}
          </DialogTitle>
          <DialogDescription>
            {gt(
              "Review hosts and groups before saving. ZeroCode skips passwords, keys and trusted fingerprints.",
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="grid gap-2 sm:grid-cols-2">
            {workspace.catalog.capabilities.hostImport === "scan" && (
              <Button variant="outline" disabled={busy} onClick={() => void load("scanHosts")}>
                <SearchIcon />
                {gt("Scan machine")}
              </Button>
            )}
            <Button variant="outline" disabled={busy} onClick={() => picker.current?.click()}>
              <FileUpIcon />
              {gt("Choose files")}
            </Button>
            <input
              ref={picker}
              type="file"
              multiple
              hidden
              aria-label={gt("SSH host files")}
              onChange={(event) => {
                const files = Array.from(event.target.files ?? []);
                event.target.value = "";
                if (files.length) void load(files);
              }}
            />
          </div>
          {!hosts.length && (
            <p className="text-sm text-muted-foreground">
              {gt(
                "Scan for PuTTY sessions and MobaXterm bookmarks, or choose an SSH config, CSV, .reg, .ini or .mxtsessions file.",
              )}
            </p>
          )}
          {workspace.catalog.capabilities.termiusImport && (
            <div className="grid gap-2">
              <Button variant="outline" disabled={busy} onClick={() => void load("scanTermius")}>
                <AppWindowIcon />
                {gt("Scan Termius")}
              </Button>
              <p className="text-sm text-muted-foreground">
                {gt(
                  "On the Windows PC, open Hosts in Termius and select one SSH host. ZeroCode selects each visible SSH host to read its details, then restores your selection.",
                )}
              </p>
            </div>
          )}
          {preview && !hosts.length && (
            <p role="status" className="text-sm">
              {gt("No SSH hosts found. Check the source and try again.")}
            </p>
          )}
          {preview?.truncated && (
            <SshFailure
              message={gt(
                "Only part of the list was read. Try fewer hosts or split files into batches under 4 MB and 500 hosts.",
              )}
            />
          )}
          {!!preview?.skipped && (
            <p className="text-xs text-muted-foreground">
              {gt(
                "{count, plural, one {Skipped # unreadable entry} other {Skipped # unreadable entries}}",
                { count: preview.skipped },
              )}
            </p>
          )}
          <SshFailure message={error} />
          {hosts.length > 0 && (
            <>
              {needsUsername && (
                <SshField label={gt("Username for hosts without one")}>
                  <Input
                    maxLength={256}
                    value={username}
                    autoCapitalize="none"
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(event) => setUsername(event.target.value)}
                  />
                </SshField>
              )}
              {hosts.length > 5 && (
                <Input
                  type="search"
                  aria-label={gt("Search SSH hosts")}
                  placeholder={gt("Search hosts and groups")}
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                />
              )}
              <div>
                <div className="mb-1 flex items-center justify-between gap-2">
                  <span role="status" className="text-sm font-medium">
                    {gt("{count} of {total} selected", {
                      count: selected.length,
                      total: hosts.length,
                    })}
                  </span>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => setExcluded(selected.length ? new Set(hosts.keys()) : new Set())}
                  >
                    {selected.length ? gt("Clear selection") : gt("Select all")}
                  </Button>
                </div>
                <div className="max-h-[min(42dvh,24rem)] divide-y overflow-y-auto rounded-lg border">
                  {rows.length === 0 && (
                    <p className="p-3 text-sm text-muted-foreground">
                      {gt("No hosts match your search.")}
                    </p>
                  )}
                  {rows
                    .slice(0, limit)
                    .map(({ host, index, endpoint, checked, missing, duplicate, disabled }) => (
                      <label
                        key={index}
                        className="flex items-center gap-3 p-3 text-sm hover:bg-muted/50"
                      >
                        <Checkbox
                          checked={checked}
                          disabled={disabled}
                          aria-label={host.label}
                          onCheckedChange={() => setExcluded(toggle(index))}
                        />
                        <span className="grid min-w-0 flex-1 gap-0.5 wrap-anywhere">
                          <span className="font-medium">{host.label}</span>
                          <span className="text-xs text-muted-foreground">{endpoint}</span>
                          <span className="text-xs text-muted-foreground">
                            {[host.source, host.group].filter(Boolean).join(" · ")}
                          </span>
                        </span>
                        {(missing || duplicate) && (
                          <span className="max-w-28 text-end text-xs text-muted-foreground">
                            {missing ? gt("Needs username") : gt("Duplicate host")}
                          </span>
                        )}
                      </label>
                    ))}
                  {rows.length > limit && (
                    <div className="grid p-2">
                      <Button size="sm" variant="ghost" onClick={() => setLimit(limit + 30)}>
                        {gt("Show more")}
                      </Button>
                    </div>
                  )}
                </div>
              </div>
            </>
          )}
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={close}>
            {gt("Cancel")}
          </Button>
          <Button disabled={busy || !selected.length} onClick={() => void save()}>
            {busy ? gt("Working…") : gt("Import selected ({count})", { count: selected.length })}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
