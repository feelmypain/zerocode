import {
  SshHost,
  containsPrivateKey,
  parseSshDestination,
  type SshAgentRequest,
  type SshCatalog,
  type SshGroup,
  type SshReply,
} from "@zerocode/contracts/ssh";
import * as Schema from "effect/Schema";
import * as Clipboard from "expo-clipboard";
import { useGT } from "gt-react-native";
import { useRef, useState } from "react";
import { View } from "react-native";
import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { uuidv4 } from "../../lib/uuid";
import { SshKeyForm, type KeyEditorMode } from "./SshKeys";
import { Choices, Help, SshField, endpoint, sshProblem, type SshOrigin } from "./sshUi";

export type HostOperation = "save" | "connect" | "both";
const isValidHost = Schema.is(SshHost);
type FormProps = {
  initial?: SshHost;
  proposal?: SshAgentRequest;
  catalog: SshCatalog;
  origin: SshOrigin;
  onChanged: (reply: SshReply) => void;
  onSubmit: (host: SshHost, operation: HostOperation, group?: SshGroup) => Promise<void>;
  onClose: () => void;
};

export function SshHostForm({
  initial,
  proposal,
  catalog,
  origin,
  onSubmit,
  onChanged,
  onClose,
}: FormProps) {
  const gt = useGT();
  const local = origin.environmentId === null;
  const { capabilities } = catalog;
  const [id] = useState(() => initial?.id ?? uuidv4());
  const [address, setAddress] = useState(initial?.hostname ?? proposal?.host ?? "");
  const [username, setUsername] = useState(initial?.username ?? proposal?.username ?? "");
  const [port, setPort] = useState(String(initial?.port ?? proposal?.port ?? 22));
  const [label, setLabel] = useState(initial?.label ?? proposal?.label ?? "");
  const [notes, setNotes] = useState(initial?.notes ?? "");
  const [production, setProduction] = useState(initial?.production ?? false);
  const [favorite, setFavorite] = useState(initial?.favorite ?? false);
  const [groupId, setGroupId] = useState(
    initial?.groupId ?? catalog.groups.find((g) => g.name === proposal?.group)?.id ?? "",
  );
  const [draftGroup, setDraftGroup] = useState<SshGroup | undefined>(() =>
    !initial && proposal?.group && !groupId ? { id: uuidv4(), name: proposal.group } : undefined,
  );
  const [auth, setAuth] = useState<SshHost["auth"]>(initial?.auth ?? "password");
  const [keyId, setKeyId] = useState(initial?.keyId ?? "");
  const selectedKey = catalog.keys.find((key) => key.id === keyId);
  const [keyForm, setKeyForm] = useState<KeyEditorMode | null>(null);
  const [policy, setPolicy] = useState<SshHost["policy"]>(initial?.policy ?? "auto");
  const [kex, setKex] = useState(initial?.kex ?? "");
  const [cipher, setCipher] = useState(initial?.cipher ?? "");
  const [advanced, setAdvanced] = useState(policy !== "auto" || !!kex || !!cipher);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [error, setError] = useState("");
  const [aliases, setAliases] = useState<readonly string[] | null>(null);
  const parsed = parseSshDestination(address);
  const host: SshHost = {
    id,
    label: label.trim() || parsed?.hostname || "",
    hostname: parsed?.hostname ?? "",
    port: parsed?.port ?? (/^\d+$/.test(port) ? Number(port) : 0),
    username: parsed?.username ?? username.trim(),
    groupId: draftGroup?.id ?? (groupId || undefined),
    production,
    favorite,
    notes: notes.trim() || undefined,
    auth,
    keyId: auth === "key" ? keyId : undefined,
    policy,
    kex: kex || undefined,
    cipher: cipher || undefined,
    lastUsedAt: initial?.lastUsedAt,
  };
  const pq = capabilities.kex.some((k) => /^(mlkem|sntrup)/i.test(k));
  const policies: { id: SshHost["policy"]; label: string }[] = [
    { id: "auto", label: gt("Automatic") },
  ];
  if (pq) policies.push({ id: "require-pq", label: gt("Require post-quantum exchange") });
  const hybrid: readonly string[] = capabilities.keyTypes.filter(
    (type) => type === "mldsa44-ed25519" || type === "mldsa87-p384",
  );
  if (pq && hybrid.length) policies.push({ id: "strict-hybrid", label: gt("Strict hybrid") });
  if (capabilities.kex.length || capabilities.ciphers.length)
    policies.push({ id: "custom", label: gt("Custom") });
  const supported =
    policies.some((p) => p.id === policy) &&
    (policy !== "custom" || Boolean(kex || cipher)) &&
    (!kex || capabilities.kex.includes(kex)) &&
    (!cipher || capabilities.ciphers.includes(cipher));
  const valid =
    isValidHost(host) &&
    supported &&
    (auth !== "key" || catalog.keys.some((k) => k.id === host.keyId)) &&
    (auth !== "auto" || capabilities.agent) &&
    (policy !== "strict-hybrid" ||
      catalog.keys.some((k) => k.id === host.keyId && hybrid.includes(k.algorithm)));
  const requested = proposal?.action === "connect";
  const oneOff = Boolean(proposal?.command);
  const parseAddress = (text: string) => {
    const fields = parseSshDestination(text);
    if (!fields) return;
    setAddress(fields.hostname);
    if (fields.username) setUsername(fields.username);
    if (fields.port) setPort(String(fields.port));
  };
  const submit = async (operation: HostOperation) => {
    if (!valid || pending.current) return;
    if (containsPrivateKey(JSON.stringify(host)) || containsPrivateKey(proposal?.command ?? "")) {
      setError(gt("Keep private keys in the key importer."));
      return;
    }
    pending.current = true;
    setError("");
    setBusy(true);
    try {
      await onSubmit(host, operation, draftGroup);
    } catch (cause) {
      setError(sshProblem(cause));
    }
    pending.current = false;
    setBusy(false);
  };
  const commit = (operation: HostOperation) => {
    if (initial && operation !== "connect" && catalog.hosts.some((h) => h.id === id)) {
      Dialog.confirm({
        title: gt("Update saved host?"),
        message: origin.label + "\n" + endpoint(initial) + " → " + endpoint(host),
        confirmText: gt("Update"),
        onConfirm: () => void submit(operation),
      });
    } else void submit(operation);
  };
  const mutate = (action: "forgetTrust" | "deleteHost") => {
    void origin.transport
      .request(
        action === "forgetTrust"
          ? { type: "forgetTrust", hostname: host.hostname, port: host.port }
          : { type: "deleteHost", id },
      )
      .then((reply) => {
        onChanged(reply);
        if (action === "deleteHost") onClose();
        else
          Dialog.alert(
            gt("Saved identity removed"),
            gt("Verify the fingerprint before trusting this host again."),
          );
      })
      .catch((cause) => setError(sshProblem(cause)));
  };
  if (keyForm)
    return (
      <SshKeyForm
        origin={origin}
        catalog={catalog}
        mode={keyForm}
        onCreated={(key, reply) => {
          setKeyId(key.id);
          setAuth("key");
          setKeyForm(null);
          onChanged(reply);
        }}
        onCancel={() => setKeyForm(null)}
      />
    );
  return (
    <>
      <Help>
        {local
          ? gt(
              "Connect directly from this device. No ZeroCode server is needed on the destination.",
            )
          : gt(
              "Keys and trusted hosts stay on the selected machine. It receives credentials you enter for this connection.",
            )}
      </Help>
      {proposal?.reason ? <AppText textRole="body">{proposal.reason}</AppText> : null}
      <SshField
        label={gt("Server address")}
        value={address}
        maxLength={1024}
        onChangeText={(text) => {
          if (text.length - address.length > 1 && parseSshDestination(text)) parseAddress(text);
          else setAddress(text);
        }}
        onBlur={() => parseAddress(address)}
        placeholder={gt("user@example.com:22")}
      />
      {address && !parsed ? (
        <Help error>
          {gt("Use a hostname, IP address or a simple SSH command without extra flags.")}
        </Help>
      ) : null}
      {!local ? (
        <Button
          size="compact"
          tone="text"
          label={gt("Suggest hosts from SSH config")}
          onPress={() =>
            void origin.transport
              .request({ type: "discover" })
              .then((reply) => setAliases(reply.discovered ?? []))
              .catch((cause) => setError(sshProblem(cause)))
          }
        />
      ) : null}
      {aliases?.length ? (
        <Choices
          options={aliases.map((alias) => ({ id: alias, label: alias }))}
          value={address}
          onChange={parseAddress}
        />
      ) : aliases ? (
        <Help>{gt("No SSH aliases found.")}</Help>
      ) : null}
      <View className="flex-row gap-2">
        <View className="flex-1">
          <SshField label={gt("Username")} value={username} onChangeText={setUsername} />
        </View>
        <View className="w-24">
          <SshField
            label={gt("Port")}
            value={port}
            keyboardType="number-pad"
            maxLength={5}
            onChangeText={setPort}
          />
        </View>
      </View>
      <AppText textRole="body">{gt("Sign in with")}</AppText>
      <Choices<SshHost["auth"]>
        value={auth}
        options={[
          { id: "password", label: gt("Password") },
          { id: "key", label: gt("Key") },
          ...(capabilities.agent ? [{ id: "auto" as const, label: gt("SSH agent") }] : []),
        ]}
        onChange={setAuth}
      />
      {auth === "password" ? (
        <Help>{gt("You will be asked each time. Passwords are never saved.")}</Help>
      ) : null}
      {auth === "key" ? (
        <>
          <Choices
            options={catalog.keys.map((k) => ({ id: k.id, label: k.name }))}
            value={keyId}
            onChange={setKeyId}
          />
          <View className="flex-row flex-wrap gap-2">
            <Button
              size="compact"
              icon="plus"
              label={gt("Generate key pair")}
              disabled={!capabilities.keyTypes.length}
              onPress={() => setKeyForm("generate")}
            />
            {local ? (
              <Button
                size="compact"
                label={gt("Import key")}
                onPress={() => setKeyForm("import")}
              />
            ) : null}
            {selectedKey ? (
              <Button
                size="compact"
                label={gt("Copy public key")}
                onPress={() => {
                  void Clipboard.setStringAsync(selectedKey.publicKey)
                    .then(() => Dialog.alert(gt("Public key copied")))
                    .catch(() => Dialog.alert(gt("Could not share the public key")));
                }}
              />
            ) : null}
          </View>
          <Help>
            {gt(
              "The server must already have the matching public key. You can also sign in with a password to install it.",
            )}
          </Help>
        </>
      ) : null}
      {!requested ? (
        <>
          <SshField
            label={gt("Display name, optional")}
            value={label}
            onChangeText={setLabel}
            placeholder={host.hostname}
          />
          <AppText textRole="body">{gt("Group")}</AppText>
          <Choices
            value={draftGroup?.id ?? groupId}
            options={[
              { id: "", label: gt("Ungrouped") },
              ...catalog.groups.map((g) => ({ id: g.id, label: g.name })),
              ...(draftGroup
                ? [{ id: draftGroup.id, label: gt("Create {name}", { name: draftGroup.name }) }]
                : []),
            ]}
            onChange={(selected) => {
              if (selected !== draftGroup?.id) {
                setDraftGroup(undefined);
                setGroupId(selected);
              }
            }}
          />
          <Button
            size="compact"
            tone="text"
            label={gt("New group")}
            onPress={() =>
              Dialog.prompt({
                title: gt("New group"),
                initialValue: "",
                confirmText: gt("Add"),
                onConfirm: (name) => {
                  if (name.trim()) setDraftGroup({ id: uuidv4(), name: name.trim() });
                },
              })
            }
          />
          <View className="flex-row flex-wrap gap-2">
            <Button
              size="compact"
              label={gt("Favorite")}
              tone={favorite ? "primary" : "secondary"}
              icon={favorite ? "checkmark" : undefined}
              onPress={() => setFavorite(!favorite)}
            />
            <Button
              size="compact"
              label={gt("Production")}
              tone={production ? "danger" : "secondary"}
              icon={production ? "checkmark" : undefined}
              onPress={() => setProduction(!production)}
            />
          </View>
        </>
      ) : null}
      <Button
        label={advanced ? gt("Hide advanced options") : gt("Advanced")}
        tone="text"
        onPress={() => setAdvanced(!advanced)}
      />
      {advanced ? (
        <>
          {!requested ? (
            <SshField
              label={gt("Notes")}
              value={notes}
              onChangeText={setNotes}
              maxLength={4096}
              multiline
            />
          ) : null}
          <AppText textRole="body">{gt("Connection security")}</AppText>
          <Choices<SshHost["policy"]>
            value={policy}
            options={policies}
            onChange={(next) => {
              if (next !== policy && next !== "custom") {
                setKex("");
                setCipher("");
              }
              setPolicy(next);
            }}
          />
          <Help>
            {gt(
              "Only supported settings are shown. Strict hybrid requires verified hybrid host and user authentication.",
            )}
          </Help>
          {policy === "custom" || kex || cipher ? (
            <>
              <AppText textRole="body">{gt("Key exchange")}</AppText>
              <Choices
                value={kex}
                onChange={setKex}
                options={[
                  { id: "", label: gt("Automatic") },
                  ...capabilities.kex.map((id) => ({ id, label: id })),
                ]}
              />
              <AppText textRole="body">{gt("Session cipher")}</AppText>
              <Choices
                value={cipher}
                onChange={setCipher}
                options={[
                  { id: "", label: gt("Automatic") },
                  ...capabilities.ciphers.map((id) => ({ id, label: id })),
                ]}
              />
            </>
          ) : null}
          {parsed ? (
            <Button
              tone="text"
              disabled={!host.port}
              label={gt("Forget saved server identity")}
              onPress={() =>
                Dialog.confirm({
                  title: gt("Forget this server identity?"),
                  message: gt(
                    "Verify the changed fingerprint with your administrator first. This resets trust for all accounts at {host} on this origin.",
                    { host: host.hostname + ":" + host.port },
                  ),
                  confirmText: gt("Forget"),
                  destructive: true,
                  onConfirm: () => mutate("forgetTrust"),
                })
              }
            />
          ) : null}
        </>
      ) : null}
      {!supported ? (
        <Help error>
          {gt(
            "The selected security settings are unavailable. Choose a supported policy or return to the original SSH client.",
          )}
        </Help>
      ) : null}
      {error ? <Help error>{error}</Help> : null}
      {valid ? (
        <AppText
          selectable
          textRole="body"
          className={production ? "text-danger-foreground" : "text-foreground"}
        >
          {origin.label + " · " + endpoint(host)}
        </AppText>
      ) : null}
      {oneOff ? (
        <View className="gap-2 rounded-2xl bg-card-alt p-4">
          <Help>
            {gt(
              "Requested command. This will run once after sign-in. Output stays in the terminal.",
            )}
          </Help>
          <AppText selectable textRole="body">
            {proposal?.command}
          </AppText>
        </View>
      ) : null}
      {proposal?.action !== "profile" ? (
        <Button
          fullWidth
          tone="primary"
          label={oneOff ? gt("Approve and run once") : gt("Connect once")}
          loading={busy}
          disabled={!valid}
          onPress={() => commit("connect")}
        />
      ) : null}
      {!requested ? (
        <>
          <Button
            fullWidth
            tone={proposal ? "primary" : "secondary"}
            label={gt("Save and connect")}
            loading={busy}
            disabled={!valid}
            onPress={() => commit("both")}
          />
          <Button
            fullWidth
            label={gt("Save host")}
            loading={busy}
            disabled={!valid}
            onPress={() => commit("save")}
          />
          {initial && catalog.hosts.some((h) => h.id === initial.id) ? (
            <Button
              fullWidth
              tone="danger"
              label={gt("Delete host")}
              disabled={busy}
              onPress={() =>
                Dialog.confirm({
                  title: gt("Delete saved host?"),
                  message: gt("Keys, active sessions and server trust are kept."),
                  confirmText: gt("Delete host"),
                  destructive: true,
                  onConfirm: () => mutate("deleteHost"),
                })
              }
            />
          ) : null}
        </>
      ) : null}
    </>
  );
}
