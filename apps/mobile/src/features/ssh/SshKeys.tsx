import {
  containsPrivateKey,
  type SshAction,
  type SshCatalog,
  type SshKey,
  type SshReply,
} from "@zerocode/contracts/ssh";
import * as Clipboard from "expo-clipboard";
import { getDocumentAsync } from "expo-document-picker";
import { File, Paths } from "expo-file-system";
import * as Sharing from "expo-sharing";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { uuidv4 } from "../../lib/uuid";
import { Choices, Help, SshField, sshProblem, type SshOrigin } from "./sshUi";

export type KeyEditorMode = "generate" | "import";
type KeyFormProps = {
  origin: SshOrigin;
  catalog: SshCatalog;
  mode: KeyEditorMode;
  onCreated: (key: SshKey, reply: SshReply) => void;
  onCancel: () => void;
};

async function pickPrivateKeyFile() {
  const result = await getDocumentAsync({ copyToCacheDirectory: true, multiple: false });
  const asset = result.assets?.[0];
  if (!asset) return null;
  const file = new File(asset.uri);
  if (!file.uri.startsWith(Paths.cache.uri.replace(/\/?$/, "/"))) throw new Error();
  try {
    if (file.size > 65536) throw new Error();
    return { text: await file.text(), name: asset.name.slice(0, 256) };
  } finally {
    file.delete();
  }
}

export function SshKeyForm({ mode, origin, catalog, onCreated, onCancel }: KeyFormProps) {
  const gt = useGT();
  const importing = mode === "import";
  const [name, setName] = useState("");
  const [comment, setComment] = useState("");
  const [passphrase, setPassphrase] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [advanced, setAdvanced] = useState(false);
  const supported = catalog.capabilities.keyTypes;
  const [algorithm, setAlgorithm] = useState(
    supported.includes("ed25519") ? "ed25519" : (supported[0] ?? ""),
  );
  const [privateKey, setPrivateKey] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const local = origin.environmentId === null;
  const acceptKey = (text: string) => {
    if (!containsPrivateKey(text) || text.length > 65536) throw new Error();
    setPrivateKey(text);
    setError("");
  };
  async function pickKey(fromClipboard: boolean) {
    try {
      if (fromClipboard) {
        acceptKey(await Clipboard.getStringAsync());
        return;
      }
      const picked = await pickPrivateKeyFile();
      if (!picked) return;
      acceptKey(picked.text);
      if (!name) setName(picked.name);
    } catch {
      setPrivateKey("");
      setError(gt("Choose a private key in a supported format, up to 64 KB."));
    }
  }
  async function submit() {
    if (busy || (importing && !local)) return;
    setBusy(true);
    setError("");
    const action: SshAction = importing
      ? { type: "importKey", name: name.trim(), privateKey, passphrase }
      : {
          type: "generateKey",
          name: name.trim(),
          passphrase,
          algorithm,
          comment: comment.trim() || undefined,
        };
    try {
      const reply = await origin.transport.request(action);
      if (reply.key) {
        setPrivateKey("");
        setPassphrase("");
        setConfirmation("");
        onCreated(reply.key, reply);
      } else setError(sshProblem(undefined));
    } catch (cause) {
      setError(sshProblem(cause));
    }
    setBusy(false);
  }
  return (
    <>
      <Help>
        {local
          ? gt(
              "Stored on this device using Keychain or Keystore protection. Keep a backup of any key you import.",
            )
          : gt(
              "The selected ZeroCode machine generates and stores this key. Only continue if you trust it with your passphrase.",
            )}
      </Help>
      <SshField
        label={gt("Key name")}
        value={name}
        onChangeText={setName}
        placeholder={gt("Work laptop")}
      />
      {importing ? (
        <View className="gap-2">
          <Help>
            {privateKey
              ? gt("Private key ready to import.")
              : gt(
                  "Choose an OpenSSH or compatible PuTTY key. Your private key stays on this device.",
                )}
          </Help>
          <View className="flex-row flex-wrap gap-2">
            <Button label={gt("Choose file")} disabled={busy} onPress={() => void pickKey(false)} />
            <Button label={gt("Paste key")} disabled={busy} onPress={() => void pickKey(true)} />
          </View>
        </View>
      ) : null}
      <SshField
        label={importing ? gt("Current passphrase, if any") : gt("Passphrase")}
        value={passphrase}
        onChangeText={setPassphrase}
        secureTextEntry
        maxLength={4096}
      />
      {!importing ? (
        <>
          <SshField
            label={gt("Repeat passphrase")}
            value={confirmation}
            onChangeText={setConfirmation}
            secureTextEntry
            maxLength={4096}
          />
          {confirmation && confirmation !== passphrase ? (
            <Help error>{gt("Passphrases do not match.")}</Help>
          ) : null}
          <Help>
            {gt("You will need this passphrase each time you sign in. ZeroCode cannot recover it.")}
          </Help>
          <Button
            tone="text"
            label={
              advanced ? gt("Hide advanced options") : gt("Advanced · {algorithm}", { algorithm })
            }
            onPress={() => setAdvanced(!advanced)}
          />
          {advanced ? (
            <>
              <AppText textRole="body">{gt("Key type")}</AppText>
              <Choices
                options={supported.map((id) => ({ id, label: id }))}
                value={algorithm}
                onChange={setAlgorithm}
              />
              <SshField
                label={gt("Public comment, optional")}
                value={comment}
                onChangeText={setComment}
              />
            </>
          ) : null}
        </>
      ) : null}
      {error ? <Help error>{error}</Help> : null}
      <Button
        fullWidth
        tone="primary"
        label={importing ? gt("Import key") : gt("Generate key pair")}
        loading={busy}
        disabled={
          !name.trim() ||
          (importing
            ? !privateKey || !local
            : !algorithm || !passphrase.trim() || passphrase !== confirmation)
        }
        onPress={() => void submit()}
      />
      <Button fullWidth tone="text" label={gt("Cancel")} disabled={busy} onPress={onCancel} />
    </>
  );
}

async function sharePublicKey(key: SshKey) {
  const file = new File(Paths.cache, "ssh-" + uuidv4() + ".pub");
  try {
    await file.write(key.publicKey.trim() + "\n");
    await Sharing.shareAsync(file.uri, { mimeType: "text/plain", UTI: "public.plain-text" });
  } finally {
    if (file.exists) file.delete();
  }
}

export function SshKeyDetails({
  identity,
  origin,
  catalog,
  onChanged,
}: {
  identity: SshKey;
  origin: SshOrigin;
  catalog: SshCatalog;
  onChanged: (reply: SshReply) => void;
}) {
  const gt = useGT();
  const [copied, setCopied] = useState(false);
  const usage = catalog.hosts.filter((h) => h.keyId === identity.id);
  const fail = () => Dialog.alert(gt("Could not share the public key"));
  const change = (name?: string) => {
    if (name !== undefined && !name.trim()) return;
    void origin.transport
      .request(
        name === undefined
          ? { type: "deleteKey", id: identity.id }
          : { type: "renameKey", id: identity.id, name: name.trim() },
      )
      .then(onChanged)
      .catch((error) => Dialog.alert(gt("Could not update key"), sshProblem(error)));
  };
  return (
    <>
      <Help>{origin.label + " · " + identity.algorithm}</Help>
      <AppText textRole="body" selectable>
        {identity.fingerprint}
      </AppText>
      <AppText textRole="footnote" selectable className="rounded-2xl bg-card-alt p-4">
        {identity.publicKey}
      </AppText>
      <Button
        tone="primary"
        fullWidth
        label={copied ? gt("Public key copied") : gt("Copy public key")}
        onPress={() =>
          void Clipboard.setStringAsync(identity.publicKey)
            .then(() => setCopied(true))
            .catch(fail)
        }
      />
      <Button
        fullWidth
        label={gt("Share .pub file")}
        onPress={() => void sharePublicKey(identity).catch(fail)}
      />
      <Help>
        {gt(
          "Add the public key in your hosting panel, or sign in and choose Install public key. Keep your original session open until the new key works.",
        )}
      </Help>
      <AppText textRole="body">
        {usage.length
          ? gt("Used by {hosts}", { hosts: usage.map((h) => h.label).join(", ") })
          : gt("No saved hosts use this key.")}
      </AppText>
      <Button
        label={gt("Rename key")}
        onPress={() =>
          Dialog.prompt({
            title: gt("Rename key"),
            initialValue: identity.name,
            confirmText: gt("Rename"),
            onConfirm: change,
          })
        }
      />
      <Button
        label={gt("Delete key")}
        disabled={usage.length > 0}
        tone="danger"
        onPress={() =>
          Dialog.confirm({
            title: gt("Delete this key?"),
            message: gt(
              "This permanently removes the private key from its storage. Remove the public key from each server separately to revoke access.",
            ),
            destructive: true,
            confirmText: gt("Delete key"),
            onConfirm: () => change(),
          })
        }
      />
    </>
  );
}
