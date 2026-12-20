import { StackActions, useNavigation } from "@react-navigation/native";
import { createSshAgentClient } from "@zerocode/client-runtime/ssh";
import { AuthTerminalOperateScope, type EnvironmentId, type ThreadId } from "@zerocode/contracts";
import type { SshAgentRequest } from "@zerocode/contracts/ssh";
import { useGT } from "gt-react-native";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { AppState, ScrollView, View } from "react-native";
import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { Sheet } from "../../components/ui/Sheet";
import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { useServerConfigs } from "../../state/entities";
import { useEnvironmentScope, useEnvironmentSessionId } from "../../state/session";
import { SshSharing } from "./sshSharing";

// An attachment can outlive both its terminal route and its chat composer.
export const sshSharing = new SshSharing((stopSharing) => {
  const subscription = AppState.addEventListener("change", (state) => {
    if (state !== "active") stopSharing();
  });
  return () => subscription.remove();
});

export function useSshAgent(environmentId: EnvironmentId | undefined) {
  const canOperate = useEnvironmentScope(environmentId ?? null, AuthTerminalOperateScope);
  const owner = useEnvironmentSessionId(environmentId ?? null);
  const configs = useServerConfigs();
  const enabled = environmentId !== undefined && configs.get(environmentId)?.sshWorkspace === true;
  return useMemo(
    () =>
      environmentId && owner && canOperate && enabled
        ? createSshAgentClient(connectionAtomRuntime, environmentId, appAtomRegistry)
        : null,
    [environmentId, owner, canOperate, enabled],
  );
}
export function useSshProposal(environmentId?: EnvironmentId, threadId?: ThreadId) {
  const agent = useSshAgent(environmentId);
  const [snapshot, setSnapshot] = useState<{
    transport: typeof agent;
    request?: SshAgentRequest;
  }>();
  // oxlint-disable-next-line zerocode/no-unreasoned-state-sync -- Subscribe to this thread's owner-scoped SSH approvals.
  useEffect(() => {
    if (!agent || !threadId) return;
    return agent.watch(threadId, (requests) =>
      setSnapshot({ transport: agent, request: requests.find((r) => r.threadId === threadId) }),
    );
  }, [agent, threadId]);
  return {
    agent,
    request:
      snapshot?.transport === agent && snapshot?.request?.threadId === threadId
        ? snapshot?.request
        : undefined,
  };
}
export function useSshAttachment() {
  return useSyncExternalStore(sshSharing.subscribe, sshSharing.current);
}

export function SshAgentNotice({
  environmentId,
  threadId,
  threadTitle,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  threadTitle: string;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const { agent, request } = useSshProposal(environmentId, threadId);
  const target = useSshAttachment();
  const [approval, setApproval] = useState<Awaited<ReturnType<typeof sshSharing.review>>>();
  const [pending, setPending] = useState(false);
  const active =
    target?.threadEnvironmentId === environmentId && target.threadId === threadId ? target : null;
  const fail = () =>
    Dialog.alert(
      gt("SSH request unavailable"),
      gt("The request expired or the session changed. Review the terminal before continuing."),
    );
  if (!request && !active) return null;
  const host = active?.session.host;
  const destination =
    active && host
      ? active.label + " · " + host.username + "@" + host.hostname + ":" + host.port
      : "";
  const label =
    request?.action === "profile"
      ? gt("Save SSH host")
      : request?.action === "connect"
        ? request.command
          ? gt("Run SSH command once")
          : gt("Open SSH terminal")
        : request?.action === "read"
          ? gt("Share terminal output")
          : request?.action === "interrupt"
            ? gt("Send Ctrl+C")
            : request?.action === "status"
              ? gt("Share connection status")
              : request?.action === "disconnect"
                ? gt("Disconnect SSH")
                : gt("Send SSH command");
  const review = () => {
    if (!request || pending) return;
    if (request.action === "profile" || request.action === "connect") {
      navigation.dispatch(
        StackActions.push("SshHosts", {
          threadEnvironmentId: environmentId,
          threadId,
          threadTitle,
          requestId: request.id,
        }),
      );
      return;
    }
    setPending(true);
    void sshSharing
      .review(request, environmentId)
      .then(setApproval)
      .catch(fail)
      .finally(() => setPending(false));
  };
  return (
    <View className="mx-3 mb-2 gap-2 rounded-2xl bg-card-alt p-3">
      {active ? (
        <View className="flex-row items-center gap-2">
          <AppText textRole="footnote" className="flex-1">
            {gt("SSH attached · {host}", { host: destination })}
          </AppText>
          <Button
            size="compact"
            tone="text"
            label={gt("Stop AI control")}
            onPress={() => sshSharing.detach()}
          />
        </View>
      ) : null}
      {request && agent ? (
        <View className="flex-row flex-wrap items-center gap-2">
          <AppText textRole="body" className="min-w-32 flex-1">
            {label}
          </AppText>
          <Button
            size="compact"
            tone="text"
            label={gt("Decline")}
            disabled={pending}
            onPress={() => void agent.decline(request).catch(fail)}
          />
          <Button
            size="compact"
            tone="primary"
            label={gt("Review")}
            loading={pending}
            onPress={review}
          />
        </View>
      ) : null}
      {approval && approval.target === active && request?.id === approval.request.id ? (
        <Sheet title={label} onClose={() => setApproval(undefined)}>
          <ScrollView
            contentInsetAdjustmentBehavior="automatic"
            contentContainerStyle={{ padding: 20, paddingBottom: 44, gap: 16 }}
          >
            <AppText textRole="body">
              {gt("Requested by the agent in {thread}", { thread: threadTitle })}
            </AppText>
            <AppText selectable textRole="body">
              {destination + "\n" + request.fingerprint}
            </AppText>
            {request.reason ? <AppText textRole="footnote">{request.reason}</AppText> : null}
            {request.action === "read" ? (
              <AppText textRole="body">
                {gt(
                  "Only the following text will be shared. Check it for secrets before approving.",
                )}
              </AppText>
            ) : null}
            {approval.excerpt ? (
              <AppText selectable className="rounded-2xl bg-card-alt p-3" textRole="footnote">
                {request.action === "read" ? approval.excerpt : approval.excerpt.slice(-480)}
              </AppText>
            ) : null}
            {request.command ? (
              <AppText selectable textRole="body">
                {request.command}
              </AppText>
            ) : null}
            <AppText textRole="footnote" className="text-foreground-muted">
              {request.action === "execute"
                ? gt(
                    "Approve only at a ready shell prompt. This sends the exact command and Return. No output will be shared.",
                  )
                : request.action === "read"
                  ? gt("Approval is valid for this excerpt only.")
                  : gt("Only the result of this action will be shared.")}
            </AppText>
            <Button
              fullWidth
              tone="primary"
              label={gt("Approve once")}
              disabled={pending}
              onPress={() => {
                setPending(true);
                setApproval(undefined);
                void sshSharing
                  .approve(approval)
                  .catch(fail)
                  .finally(() => setPending(false));
              }}
            />
            <Button
              fullWidth
              label={gt("Decline")}
              onPress={() => {
                setApproval(undefined);
                void agent?.decline(request).catch(fail);
              }}
            />
          </ScrollView>
        </Sheet>
      ) : null}
    </View>
  );
}
