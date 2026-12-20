import {
  StackActions,
  useIsFocused,
  useNavigation,
  type StaticScreenProps,
} from "@react-navigation/native";
import type { SshAgentClient } from "@zerocode/client-runtime/ssh";
import { groupSshHosts, upsertSshSession } from "@zerocode/client-runtime/ssh-state";
import type { EnvironmentId } from "@zerocode/contracts";
import type {
  SshAction,
  SshAgentRequest,
  SshCatalog,
  SshGroup,
  SshHost,
  SshKey,
  SshReply,
  SshSession,
} from "@zerocode/contracts/ssh";
import { useGT } from "gt-react-native";
import { useEffect, useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AppBar } from "../../components/ui/AppBar";
import { AppText, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListRow } from "../../components/ui/ListRow";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { Sheet } from "../../components/ui/Sheet";
import { uuidv4 } from "../../lib/uuid";
import { useSshProposal } from "./SshAgentNotice";
import { SshHostForm, type HostOperation } from "./SshHostForm";
import { SshHostImport } from "./SshHostImport";
import { SshKeyDetails, SshKeyForm, type KeyEditorMode } from "./SshKeys";
import { reportConnection } from "./sshSharing";
import {
  Choices,
  Help,
  SshForm,
  endpoint,
  sshProblem,
  useSshOrigin,
  type SshOrigin,
  type ThreadContext,
} from "./sshUi";

type Params = ThreadContext & { importKey?: boolean; requestId?: string; threadTitle?: string };
type Tab = "hosts" | "groups" | "keys";
type Editor =
  | { type: "importHosts" }
  | { type: "host"; host?: SshHost }
  | { type: "key"; key: SshKey }
  | { type: "createKey"; mode: KeyEditorMode }
  | { type: "group"; group: SshGroup };

export function SshHostsRouteScreen({ route }: StaticScreenProps<Params | undefined>) {
  const params = route.params ?? {};
  const gt = useGT();
  const navigation = useNavigation();
  const [environmentId, setEnvironmentId] = useState<EnvironmentId | null>(null);
  const { origin, label, machines } = useSshOrigin(environmentId);
  const { agent, request } = useSshProposal(
    params.requestId ? params.threadEnvironmentId : undefined,
    params.requestId ? params.threadId : undefined,
  );
  const proposal = params.requestId && request?.id === params.requestId ? request : undefined;
  const [picker, setPicker] = useState(false);
  const choose = (id: EnvironmentId | null) => {
    setEnvironmentId(id);
    setPicker(false);
  };
  return (
    <>
      <AppBar
        title={
          proposal?.action === "profile"
            ? gt("Review SSH host")
            : proposal
              ? gt("Review connection")
              : gt("SSH hosts")
        }
        subtitle={label}
        onBack={() => navigation.goBack()}
      />
      <ScreenContent surface="screen">
        <View className="flex-1 bg-screen">
          <OriginView
            key={(origin?.id ?? "unavailable") + "/" + (origin?.owner ?? "")}
            origin={origin}
            label={label}
            onPick={() => setPicker(true)}
            params={params}
            proposal={proposal}
            agent={agent}
          />
        </View>
      </ScreenContent>
      {picker ? (
        <Sheet title={gt("Connect from")} onClose={() => setPicker(false)}>
          <SshForm>
            <View className="overflow-hidden rounded-2xl">
              <ListRow
                label={gt("This device")}
                description={gt("Connect directly with this device’s network and keys.")}
                selected={environmentId === null}
                onPress={() => choose(null)}
              />
            </View>
            <AppText textRole="body">{gt("Via a ZeroCode machine")}</AppText>
            <Help>
              {gt(
                "Use a paired machine’s network, keys and trusted hosts. Changing machines clears this draft. Keys never move between machines.",
              )}
            </Help>
            <View className="overflow-hidden rounded-2xl">
              {machines.map((machine) => (
                <ListRow
                  key={machine.environmentId}
                  label={machine.name}
                  description={
                    machine.available ? undefined : gt("Connect or update this machine to use SSH.")
                  }
                  disabled={!machine.available}
                  selected={machine.environmentId === environmentId}
                  onPress={() => choose(machine.environmentId)}
                />
              ))}
            </View>
            {!machines.length ? (
              <Help>{gt("Pair a ZeroCode machine in Settings to use its network.")}</Help>
            ) : null}
          </SshForm>
        </Sheet>
      ) : null}
    </>
  );
}

function OriginView({
  origin,
  label,
  onPick,
  params,
  proposal,
  agent,
}: {
  origin: SshOrigin | null;
  label: string;
  onPick: () => void;
  params: Params;
  proposal?: SshAgentRequest;
  agent: SshAgentClient | null;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const focused = useIsFocused();
  const [catalog, setCatalog] = useState<SshCatalog>();
  const [sessions, setSessions] = useState<readonly SshSession[]>([]);
  const [tab, setTab] = useState<Tab>(params.importKey ? "keys" : "hosts");
  const [editor, setEditor] = useState<Editor | null>(
    params.importKey && origin?.environmentId === null
      ? { type: "createKey", mode: "import" }
      : null,
  );
  const [query, setQuery] = useState("");
  const [selectedHostId, setSelectedHostId] = useState<string>();
  const proposedHosts =
    proposal?.action === "connect" && proposal.host
      ? catalog?.hosts.filter((h) => h.id === proposal.host || h.label === proposal.host)
      : undefined;
  const selectedHost =
    selectedHostId === undefined
      ? proposedHosts?.length === 1
        ? proposedHosts[0]
        : undefined
      : catalog?.hosts.find((h) => h.id === selectedHostId);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const transport = origin?.transport;
  const local = origin?.environmentId === null;

  // oxlint-disable-next-line zerocode/no-unreasoned-state-sync -- Observe sessions only while the host picker is visible.
  useEffect(() => {
    if (!transport || !focused) return;
    let active = true;
    let updated: readonly SshSession[] | undefined = [];
    const limit = local ? 8 : 12;
    const stop = transport.subscribe((event) => {
      if (!active || event.type !== "session") return;
      const { session } = event;
      if (updated) updated = upsertSshSession(updated, session, limit);
      else setSessions((previous) => upsertSshSession(previous, session, limit));
    });
    void Promise.all([
      transport.request({ type: "catalog" }),
      transport.request({ type: "sessions" }),
    ])
      .then(([catalogReply, sessionsReply]) => {
        if (!active) return;
        setCatalog(catalogReply.catalog);
        let current = sessionsReply.sessions ?? [];
        for (const session of updated ?? []) current = upsertSshSession(current, session, limit);
        updated = undefined;
        setSessions(current);
        setError("");
      })
      .catch((cause) => {
        updated = undefined;
        if (active) setError(sshProblem(cause));
      });
    return () => {
      active = false;
      stop();
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- A manual retry must fetch a fresh owner snapshot.
  }, [transport, focused, refresh, local]);
  const changed = (reply: SshReply) => {
    if (reply.catalog) setCatalog(reply.catalog);
    else setRefresh((n) => n + 1);
  };
  const mutate = (action: SshAction) => {
    if (!transport) return;
    void transport
      .request(action)
      .then((reply) => {
        changed(reply);
        setEditor(null);
      })
      .catch((cause) => Dialog.alert(gt("Could not save changes"), sshProblem(cause)));
  };
  const editGroup = (group?: SshGroup) =>
    Dialog.prompt({
      title: group ? gt("Rename group") : gt("New group"),
      confirmText: gt("Save"),
      initialValue: group?.name ?? "",
      onConfirm: (name) => {
        if (name.trim())
          mutate({ type: "saveGroup", group: { id: group?.id ?? uuidv4(), name: name.trim() } });
      },
    });
  const open = (session: SshSession) => {
    if (!origin) return;
    const route = {
      sessionId: session.id,
      environmentId: origin.environmentId,
      threadId: params.threadId,
      threadEnvironmentId: params.threadEnvironmentId,
    };
    navigation.dispatch(
      proposal ? StackActions.replace("SshSession", route) : StackActions.push("SshSession", route),
    );
  };
  async function submit(host: SshHost, operation: HostOperation, group?: SshGroup) {
    if (!origin || !transport) return;
    if (params.requestId) {
      if (!agent || !proposal || proposal.id !== params.requestId) throw new Error();
      await agent.claim(proposal);
    }
    const execute = async () => {
      if (operation !== "connect") {
        if (group) await transport.request({ type: "saveGroup", group });
        changed(await transport.request({ type: "saveHost", host }));
      }
      if (operation === "save") {
        setEditor(null);
        if (agent && proposal) {
          await agent.complete(proposal, { message: profileResult(host) });
          navigation.goBack();
        }
        return;
      }
      const { session } = await transport.request({
        type: "connect",
        host,
        cols: 80,
        rows: 24,
        command: proposal?.command,
      });
      if (!session) throw new Error();
      if (agent && proposal) {
        if (proposal.action === "profile")
          await agent.complete(proposal, { message: profileResult(host) });
        else reportConnection(transport, session, agent, proposal);
      }
      setEditor(null);
      open(session);
    };
    await execute().catch(async (cause: unknown) => {
      if (agent && proposal)
        await agent
          .complete(proposal, { message: gt("Could not complete the SSH request.") })
          .catch(() => {});
      throw cause;
    });
  }

  const sections =
    catalog && tab !== "keys" && !proposal
      ? groupSshHosts(catalog, tab === "hosts" ? query : "")
      : [];
  const status = (s: SshSession) =>
    s.status === "connected"
      ? gt("Connected")
      : s.status === "exited"
        ? gt("Ended")
        : gt("Signing in");
  const hostRow = (h: SshHost) => (
    <ListRow
      key={h.id}
      label={(h.favorite ? "★ " : "") + h.label}
      description={endpoint(h)}
      detail={
        h.production
          ? gt("Production")
          : h.lastUsedAt
            ? new Date(h.lastUsedAt).toLocaleDateString()
            : undefined
      }
      onPress={() => setEditor({ type: "host", host: h })}
    />
  );
  const formProps = { onChanged: changed, onSubmit: submit, onClose: () => setEditor(null) };
  return (
    <>
      <ScreenScrollView
        className="flex-1 bg-screen"
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
        contentContainerStyle={{
          paddingHorizontal: 16,
          paddingTop: 12,
          paddingBottom: 24 + insets.bottom,
          gap: 16,
        }}
      >
        <View className="overflow-hidden rounded-2xl">
          <ListRow
            icon={origin?.environmentId === null ? "terminal" : "desktopcomputer"}
            label={label}
            description={
              origin?.environmentId === null
                ? gt("Direct connection")
                : gt("Through a paired ZeroCode machine")
            }
            onPress={onPick}
          />
        </View>
        {!origin ? (
          <Help error>
            {gt(
              "This machine is offline or does not allow SSH. Select another origin or reconnect.",
            )}
          </Help>
        ) : error ? (
          <>
            <Help error>{error}</Help>
            <Button label={gt("Retry")} onPress={() => setRefresh((n) => n + 1)} />
          </>
        ) : !catalog ? (
          <Help>{gt("Loading SSH hosts…")}</Help>
        ) : params.requestId ? (
          proposal ? (
            <>
              <Help>
                {gt("Requested by the agent in {thread}", {
                  thread: params.threadTitle ?? gt("this chat"),
                })}
              </Help>
              {proposal.action === "connect" && catalog.hosts.length ? (
                <>
                  <AppText textRole="body">{gt("Use a saved host or enter a new address")}</AppText>
                  <Choices
                    value={selectedHost?.id ?? ""}
                    options={[
                      { id: "", label: gt("New address") },
                      ...catalog.hosts.map((h) => ({ id: h.id, label: h.label })),
                    ]}
                    onChange={setSelectedHostId}
                  />
                </>
              ) : null}
              <SshHostForm
                key={selectedHost?.id ?? proposal.id}
                catalog={catalog}
                initial={selectedHost}
                origin={origin}
                proposal={proposal}
                {...formProps}
              />
              <Button
                label={gt("Decline")}
                tone="text"
                onPress={() => {
                  void agent?.decline(proposal).catch(() => {});
                  navigation.goBack();
                }}
              />
            </>
          ) : (
            <Help>
              {gt("Waiting for an active SSH request. Return to chat if it has expired.")}
            </Help>
          )
        ) : (
          <>
            <Choices<Tab>
              options={[
                { id: "hosts", label: gt("Hosts") },
                { id: "groups", label: gt("Groups") },
                { id: "keys", label: gt("Keys") },
              ]}
              value={tab}
              onChange={setTab}
            />
            {tab === "hosts" ? (
              <>
                <Button
                  tone="primary"
                  icon="plus"
                  label={gt("New connection")}
                  fullWidth
                  onPress={() => setEditor({ type: "host" })}
                />
                {catalog.capabilities.hostImport && (
                  <Button
                    fullWidth
                    label={gt("Import hosts")}
                    onPress={() => setEditor({ type: "importHosts" })}
                  />
                )}
                {sessions.length ? (
                  <>
                    <AppText textRole="body">{gt("Sessions")}</AppText>
                    <View className="overflow-hidden rounded-2xl">
                      {sessions.map((s) => (
                        <ListRow
                          key={s.id}
                          icon="terminal"
                          label={s.host.label}
                          description={endpoint(s.host)}
                          detail={status(s)}
                          onPress={() => open(s)}
                        />
                      ))}
                    </View>
                  </>
                ) : null}
                {catalog.hosts.length ? (
                  <>
                    <AppTextInput
                      accessibilityLabel={gt("Search SSH hosts")}
                      placeholder={gt("Search hosts and groups")}
                      value={query}
                      onChangeText={setQuery}
                      autoCorrect={false}
                      autoCapitalize="none"
                    />
                    {!sections.length ? <Help>{gt("No matching hosts.")}</Help> : null}
                    {sections.map(({ group, hosts: members }) => {
                      return members.length ? (
                        <View key={group?.id ?? ""} className="gap-2">
                          <AppText textRole="footnote" className="text-foreground-muted">
                            {group?.name ?? gt("Ungrouped")}
                          </AppText>
                          <View className="overflow-hidden rounded-2xl">
                            {members.map(hostRow)}
                          </View>
                        </View>
                      ) : null;
                    })}
                  </>
                ) : (
                  <Help>
                    {gt(
                      "Start with a server address and username. Connect once or save the host for next time.",
                    )}
                  </Help>
                )}
              </>
            ) : tab === "groups" ? (
              <>
                <Button
                  tone="primary"
                  fullWidth
                  label={gt("New group")}
                  icon="plus"
                  onPress={() => editGroup()}
                />
                <Help>
                  {gt(
                    "Choose a group while saving or editing a host. Moving hosts keeps their sign-in settings.",
                  )}
                </Help>
                <View className="overflow-hidden rounded-2xl">
                  {sections.map(
                    ({ group, hosts }) =>
                      group && (
                        <ListRow
                          key={group.id}
                          label={group.name}
                          detail={String(hosts.length)}
                          onPress={() => setEditor({ type: "group", group })}
                        />
                      ),
                  )}
                </View>
              </>
            ) : (
              <>
                <Button
                  tone="primary"
                  fullWidth
                  label={gt("Generate key pair")}
                  disabled={!catalog.capabilities.keyTypes.length}
                  icon="plus"
                  onPress={() => setEditor({ type: "createKey", mode: "generate" })}
                />
                {origin.environmentId === null ? (
                  <Button
                    fullWidth
                    label={gt("Import key")}
                    onPress={() => setEditor({ type: "createKey", mode: "import" })}
                  />
                ) : null}
                <Help>
                  {origin.environmentId === null
                    ? gt("Private keys stay on this device. Share only the public key.")
                    : gt(
                        "These keys stay on the selected machine. Import private keys locally on that machine.",
                      )}
                </Help>
                <View className="overflow-hidden rounded-2xl">
                  {catalog.keys.map((key) => (
                    <ListRow
                      key={key.id}
                      label={key.name}
                      description={key.fingerprint}
                      detail={key.algorithm}
                      onPress={() => setEditor({ type: "key", key })}
                    />
                  ))}
                </View>
              </>
            )}
          </>
        )}
      </ScreenScrollView>
      {editor && catalog && origin ? (
        <Sheet
          title={
            editor.type === "importHosts"
              ? gt("Import hosts")
              : editor.type === "group"
                ? editor.group.name
                : editor.type === "host"
                  ? (editor.host?.label ?? gt("New connection"))
                  : editor.type === "key"
                    ? editor.key.name
                    : editor.mode === "import"
                      ? gt("Import key")
                      : gt("Generate key pair")
          }
          onClose={() => setEditor(null)}
        >
          <SshForm>
            <Help>{label}</Help>
            {editor.type === "importHosts" ? (
              <SshHostImport
                origin={origin}
                catalog={catalog}
                onImported={(reply) => {
                  changed(reply);
                  setQuery("");
                  setEditor(null);
                }}
                onCancel={() => setEditor(null)}
              />
            ) : editor.type === "group" ? (
              <>
                <Button label={gt("Rename group")} onPress={() => editGroup(editor.group)} />
                <Button
                  tone="danger"
                  label={gt("Delete group")}
                  onPress={() =>
                    Dialog.confirm({
                      title: gt("Delete group?"),
                      message: gt("Hosts will move to Ungrouped and keep their sign-in settings."),
                      confirmText: gt("Delete group"),
                      destructive: true,
                      onConfirm: () => mutate({ type: "deleteGroup", id: editor.group.id }),
                    })
                  }
                />
              </>
            ) : editor.type === "host" ? (
              <SshHostForm initial={editor.host} catalog={catalog} origin={origin} {...formProps} />
            ) : editor.type === "createKey" ? (
              <SshKeyForm
                origin={origin}
                catalog={catalog}
                mode={editor.mode}
                onCreated={(key, reply) => {
                  changed(reply);
                  setEditor({ type: "key", key });
                }}
                onCancel={() => setEditor(null)}
              />
            ) : (
              <SshKeyDetails
                identity={editor.key}
                origin={origin}
                catalog={catalog}
                onChanged={(reply) => {
                  changed(reply);
                  setEditor(null);
                }}
              />
            )}
          </SshForm>
        </Sheet>
      ) : null}
    </>
  );
}
function profileResult(host: SshHost) {
  return (
    "User saved SSH profile " +
    JSON.stringify({ id: host.id, label: host.label }) +
    ". No terminal access granted."
  );
}
