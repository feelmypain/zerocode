import type { SshPrompt, SshSession } from "@zerocode/contracts/ssh";
import { T, useGT } from "gt-react";
import { ShieldCheckIcon } from "lucide-react";
import { useId, useState } from "react";
import { Alert, AlertDescription } from "../ui/alert";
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
import { Spinner } from "../ui/spinner";
import { SshFailure, SshField } from "./SshControls";
import { sshAddress } from "./sshWorkspace.logic";
import { type SshWorkspace } from "./useSshWorkspace";

export function SshAuthDialog({
  workspace,
  prompt,
  session,
}: {
  workspace: SshWorkspace;
  prompt: SshPrompt;
  session: SshSession;
}) {
  const gt = useGT();
  const formId = useId();
  const trust = prompt.kind === "trust";
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const answer = async (value: string | null) => {
    if (busy) return;
    setBusy(true);
    try {
      await workspace.answer(prompt, value);
    } catch {
      setError(gt("The prompt could not be answered. Check your connection and try again."));
      setBusy(false);
    }
  };
  const secretLabel =
    prompt.kind === "passphrase"
      ? gt("Key passphrase")
      : prompt.kind === "password"
        ? gt("Server password")
        : gt("Verification response");
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) void answer(null);
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            {trust
              ? gt("Verify server identity")
              : gt("Sign in to {server}", { server: session.host.label })}
          </DialogTitle>
          <DialogDescription>
            {workspace.origin.label} → <bdi dir="ltr">{sshAddress(session.host)}</bdi>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="grid gap-4">
            {trust ? (
              <Alert variant="warning">
                <ShieldCheckIcon />
                <AlertDescription>
                  <T>
                    Compare this fingerprint with the one from your hosting provider or
                    administrator. Cancel if you cannot verify it.
                  </T>
                  <code className="mt-2 block select-text break-all text-sm" dir="ltr">
                    {prompt.fingerprint ?? gt("Fingerprint unavailable")}
                  </code>
                </AlertDescription>
              </Alert>
            ) : (
              <form
                id={formId}
                autoComplete="off"
                className="grid gap-3"
                onSubmit={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  const value = String(new FormData(event.currentTarget).get("secret") ?? "");
                  event.currentTarget.reset();
                  void answer(value);
                }}
              >
                {prompt.message && (
                  <p className="select-text break-words text-sm text-muted-foreground" dir="auto">
                    {prompt.message}
                  </p>
                )}
                <SshField label={secretLabel}>
                  <Input
                    type="password"
                    maxLength={4096}
                    name="secret"
                    spellCheck={false}
                    autoComplete="new-password"
                    disabled={busy}
                  />
                </SshField>
                <p className="text-xs text-muted-foreground">
                  <T>
                    Used for this sign-in only. This answer stays out of chat and terminal history.
                  </T>
                </p>
              </form>
            )}
            <SshFailure message={error} />
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={() => void answer(null)}>
            <T>Cancel</T>
          </Button>
          {trust ? (
            <Button
              disabled={busy || !/^SHA256:[A-Za-z0-9+/]{43}=?$/.test(prompt.fingerprint ?? "")}
              onClick={() => void answer("yes")}
            >
              <T>Trust and continue</T>
            </Button>
          ) : (
            <Button form={formId} type="submit" disabled={busy}>
              {busy && <Spinner />}
              <T>Continue</T>
            </Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
