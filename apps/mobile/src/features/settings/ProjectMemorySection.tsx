import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@zerocode/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@zerocode/client-runtime/state/runtime";
import type { EnvironmentProject } from "@zerocode/client-runtime/state/shell";
import { PROJECT_MEMORY_MAX_CHARS, serverSupportsProjectMemory } from "@zerocode/contracts";
import { AsyncResult } from "effect/reactivity";
import { T, useGT, Var } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { m } from "../../i18n/messages";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";

export function ProjectMemorySection(props: {
  readonly member: EnvironmentProject;
  readonly title: string;
}) {
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(props.member.environmentId));
  if (!serverSupportsProjectMemory(serverConfig?.environment)) return null;
  return <ProjectMemorySectionEditor {...props} />;
}

function ProjectMemorySectionEditor(props: {
  readonly member: EnvironmentProject;
  readonly title: string;
}) {
  const { member, title } = props;
  const gt = useGT();
  const canEdit = useAtomValue(projectEnvironment.setMemory.permissionAtom(member.environmentId));
  const memoryQuery = useEnvironmentQuery(
    projectEnvironment.getMemory({
      environmentId: member.environmentId,
      input: { projectId: member.id },
    }),
  );
  const saveMemory = useAtomCommand(projectEnvironment.setMemory, { reportFailure: false });
  const [draft, setDraft] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  const savedContent = memoryQuery.data?.content ?? "";
  const value = draft ?? savedContent;
  const maxChars = memoryQuery.data?.maxChars ?? PROJECT_MEMORY_MAX_CHARS;
  const charCount = Array.from(value.trim()).length;
  const isOverLimit = charCount > maxChars;
  const isDirty = draft !== null && draft.trim() !== savedContent.trim();

  const persist = async (nextContent: string) => {
    setIsSaving(true);
    const result = await saveMemory({
      environmentId: member.environmentId,
      input: { projectId: member.id, content: nextContent },
    });
    setIsSaving(false);
    if (AsyncResult.isSuccess(result)) {
      setDraft(null);
    } else if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      Dialog.alert(
        gt("Failed to save project memory"),
        errorDisplayMessage(error, m) ?? gt("Try again."),
      );
    }
  };

  const confirmClear = () => {
    Dialog.confirm({
      title: gt("Clear project memory?"),
      message: gt("This removes the saved notes for this project."),
      confirmText: gt("Clear"),
      destructive: true,
      onConfirm: () => void persist(""),
    });
  };

  return (
    <SettingsSection title={title}>
      <View className="gap-3 px-4 py-3.5">
        <Text className="text-xs leading-relaxed text-foreground-muted">
          <T>
            Curated notes injected at the start of every session in this project and in Super
            Projects that attach it. Do not store secrets or tokens.
          </T>
        </Text>
        <AppTextInput
          multiline
          textAlignVertical="top"
          editable={canEdit && !isSaving && !memoryQuery.isPending}
          value={value}
          onChangeText={setDraft}
          placeholder={gt(
            "Architecture conventions, build/test commands, deployment order, or key invariants...",
          )}
          className="min-h-28 rounded-xl border border-border bg-background px-3 py-2.5 text-sm text-foreground"
        />
        <View className="flex-row items-center justify-between gap-2">
          <Text
            className={
              isOverLimit ? "text-xs font-medium text-danger" : "text-xs text-foreground-muted"
            }
          >
            <T>
              <Var>{charCount.toLocaleString()}</Var> / <Var>{maxChars.toLocaleString()}</Var>{" "}
              characters
            </T>
          </Text>
          <View className="flex-row items-center gap-2">
            {savedContent.length > 0 ? (
              <Button
                label={gt("Clear")}
                tone="secondary"
                size="compact"
                disabled={!canEdit || isSaving}
                onPress={confirmClear}
              />
            ) : null}
            {isDirty ? (
              <Button
                label={gt("Discard")}
                tone="secondary"
                size="compact"
                disabled={isSaving}
                onPress={() => setDraft(null)}
              />
            ) : null}
            <Button
              label={isSaving ? gt("Saving…") : gt("Save")}
              tone="primary"
              size="compact"
              disabled={!canEdit || !isDirty || isOverLimit || isSaving}
              onPress={() => void persist(value)}
            />
          </View>
        </View>
      </View>
    </SettingsSection>
  );
}
