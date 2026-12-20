import { T, useGT } from "gt-react";
import { useState, type ReactNode } from "react";
import { type SshGroup, containsPrivateKey } from "@zerocode/contracts/ssh";
import { randomUUID } from "../../lib/utils";
import { Alert, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { Dialog, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { sshError, type SshOrigin, type SshWorkspace } from "./useSshWorkspace";

export function SshSelect<Value extends string>({
  value,
  items,
  label,
  onChange,
}: {
  value: Value;
  items: readonly { value: Value; label: string; disabled?: boolean }[];
  label: string;
  onChange: (value: Value) => void;
}) {
  return (
    <Select<Value>
      value={value}
      items={[...items]}
      onValueChange={(next) => {
        if (next !== null) onChange(next);
      }}
    >
      <SelectTrigger aria-label={label}>
        <SelectValue />
      </SelectTrigger>
      <SelectPopup>
        {items.map((item) => (
          <SelectItem key={item.value} value={item.value} disabled={item.disabled}>
            {item.label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

export function SshOriginPicker({
  origins,
  active,
  pick,
}: {
  origins: readonly SshOrigin[];
  active: SshOrigin | undefined;
  pick: (id: string) => void;
}) {
  const gt = useGT();
  const items = origins.map((origin) => ({ value: origin.id, label: origin.label }));
  if (!active) items.unshift({ value: "", label: gt("Choose a machine") });
  return (
    <div className="flex min-w-0 items-center gap-2">
      <span className="hidden shrink-0 text-xs text-muted-foreground sm:block">
        <T>Connect from</T>
      </span>
      <div className="min-w-0 max-w-60">
        <SshSelect
          label={gt("Connect from")}
          value={active?.id ?? ""}
          items={items}
          onChange={(value) => {
            if (value) pick(value);
          }}
        />
      </div>
    </div>
  );
}

export function SshField({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="grid min-w-0 gap-1.5 text-sm font-medium">
      {label}
      {children}
    </label>
  );
}

export function SshFailure({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <Alert variant="error" role="alert">
      <AlertDescription>{message}</AlertDescription>
    </Alert>
  );
}

export function SshGroupDialog({
  workspace,
  group,
  suggestedName,
  onClose,
}: {
  workspace: SshWorkspace;
  group?: SshGroup | undefined;
  suggestedName?: string;
  onClose: (group?: SshGroup) => void;
}) {
  const gt = useGT();
  const [id] = useState(() => group?.id ?? randomUUID());
  const [name, setName] = useState(group?.name ?? suggestedName ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    if (saving || !name.trim()) return;
    if (containsPrivateKey(name))
      return setError(gt("Choose a name without sensitive information."));
    if (
      workspace.catalog.groups.some(
        (item) =>
          item.id !== id && item.name.toLocaleLowerCase() === name.trim().toLocaleLowerCase(),
      )
    ) {
      return setError(gt("A group with this name already exists."));
    }
    const next = { id, name: name.trim() };
    setSaving(true);
    try {
      await workspace.change({ type: "saveGroup", group: next });
      onClose(next);
    } catch (cause) {
      setError(sshError(cause));
      setSaving(false);
    }
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{group ? gt("Rename group") : gt("New group")}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <form
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              event.stopPropagation();
              void save();
            }}
          >
            <SshField label={gt("Group name")}>
              <Input
                maxLength={256}
                placeholder={gt("Production")}
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
            </SshField>
            <SshFailure message={error} />
            <div className="flex justify-end gap-2">
              <Button variant="outline" disabled={saving} onClick={() => onClose()}>
                <T>Cancel</T>
              </Button>
              <Button type="submit" disabled={saving || !name.trim()}>
                {group ? gt("Rename") : gt("Create group")}
              </Button>
            </div>
          </form>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
