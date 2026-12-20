import { createRemoteSshClient, type SshClient } from "@zerocode/client-runtime/ssh";
import { AuthTerminalOperateScope, type EnvironmentId, type ThreadId } from "@zerocode/contracts";
import { SshError, type SshHost } from "@zerocode/contracts/ssh";
import * as Schema from "effect/Schema";
import { msg, useGT } from "gt-react-native";
import { useMemo, type ReactNode } from "react";
import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AppText, AppTextInput, type AppTextInputProps } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { connectionAtomRuntime } from "../../connection/runtime";
import { m } from "../../i18n/messages";
import { appAtomRegistry } from "../../state/atom-registry";
import { useServerConfigs } from "../../state/entities";
import { useEnvironmentScope, useEnvironmentSessionId } from "../../state/session";
import { useSavedRemoteConnections } from "../../state/use-remote-environment-registry";
import { useWorkspaceEnvironments } from "../../state/workspace";
import { deviceSshClient } from "./deviceSsh";
import { DeviceSshError } from "./deviceSshStore";

export type ThreadContext = {
  threadEnvironmentId?: EnvironmentId;
  threadId?: ThreadId;
};
export type SshOrigin = {
  environmentId: EnvironmentId | null;
  id: string;
  label: string;
  transport: SshClient;
  owner: string;
};

export function useSshOrigin(environmentId: EnvironmentId | null) {
  const gt = useGT();
  const environments = useWorkspaceEnvironments();
  const { savedConnectionsById } = useSavedRemoteConnections();
  const configs = useServerConfigs();
  const canOperate = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
  const owner = useEnvironmentSessionId(environmentId);
  const machines = environments
    .filter((e) => e.isEnabled)
    .map((e) => ({
      environmentId: e.environmentId,
      name: savedConnectionsById[e.environmentId]?.environmentLabel ?? String(e.environmentId),
      available:
        e.connectionState === "connected" && configs.get(e.environmentId)?.sshWorkspace === true,
    }));
  const machine = machines.find((e) => e.environmentId === environmentId);
  const label =
    environmentId === null
      ? gt("This device")
      : gt("Via {name}", { name: machine?.name ?? String(environmentId) });
  const transport = useMemo(
    () =>
      environmentId === null
        ? deviceSshClient
        : createRemoteSshClient(connectionAtomRuntime, environmentId, appAtomRegistry),
    [environmentId],
  );
  const origin: SshOrigin | null =
    environmentId === null || (machine?.available && canOperate && owner)
      ? {
          environmentId,
          label,
          id: environmentId ?? "device",
          transport,
          owner: environmentId === null ? "device" : (owner ?? ""),
        }
      : null;
  return { origin, label, machines };
}

export function endpoint(host: Pick<SshHost, "username" | "hostname" | "port">) {
  const destination = host.hostname.includes(":") ? "[" + host.hostname + "]" : host.hostname;
  return host.username + "@" + destination + ":" + host.port;
}

const isDeviceError = Schema.is(DeviceSshError);
const isServerError = Schema.is(SshError);
export function sshProblem(error: unknown) {
  if (isDeviceError(error) || isServerError(error)) return error.message;
  return m(msg("Could not complete the SSH request. Check the connection and permissions."));
}
export function SshField({ label, ...props }: AppTextInputProps & { label: string }) {
  return (
    <View className="gap-1.5">
      <AppText textRole="footnote" className="text-foreground-muted">
        {label}
      </AppText>
      <AppTextInput
        accessibilityLabel={label}
        autoCapitalize="none"
        autoCorrect={false}
        autoComplete="off"
        spellCheck={false}
        maxLength={256}
        {...props}
      />
    </View>
  );
}
export function SshForm({ children }: { children: ReactNode }) {
  const insets = useSafeAreaInsets();
  return (
    <ScrollView
      nestedScrollEnabled
      keyboardShouldPersistTaps="handled"
      contentInsetAdjustmentBehavior="automatic"
      automaticallyAdjustKeyboardInsets
      contentContainerStyle={{
        paddingHorizontal: 20,
        paddingTop: 12,
        paddingBottom: 24 + insets.bottom,
        gap: 16,
      }}
    >
      {children}
    </ScrollView>
  );
}
export function Help({ children, error = false }: { children: ReactNode; error?: boolean }) {
  return (
    <AppText
      textRole="footnote"
      accessibilityRole={error ? "alert" : undefined}
      className={error ? "text-danger-foreground" : "text-foreground-muted"}
    >
      {children}
    </AppText>
  );
}
export function Choices<T extends string>({
  options,
  value,
  onChange,
}: {
  options: readonly { id: T; label: string }[];
  value: T;
  onChange: (value: T) => void;
}) {
  return (
    <View className="flex-row flex-wrap gap-2">
      {options.map((o) => (
        <Button
          key={o.id}
          size="compact"
          label={o.label}
          tone={o.id === value ? "primary" : "secondary"}
          icon={o.id === value ? "checkmark" : undefined}
          onPress={() => onChange(o.id)}
        />
      ))}
    </View>
  );
}
