import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@zerocode/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@zerocode/client-runtime/state/runtime";
import { PROJECT_MEMORY_MAX_CHARS, serverSupportsProjectMemory } from "@zerocode/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import { useState } from "react";

import type { SidebarProjectGroupMember } from "../../sidebarProjectGrouping";
import { useEnvironments } from "../../state/environments";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SettingsSection } from "./settingsLayout";

export function ProjectMemorySettings({
  members,
}: {
  readonly members: ReadonlyArray<SidebarProjectGroupMember>;
}) {
  const gt = useGT();
  const { environments } = useEnvironments();
  const checkouts = members.filter((member) => {
    if (member.isScratch) return false;
    const environment = environments.find((entry) => entry.environmentId === member.environmentId);
    return serverSupportsProjectMemory(environment?.serverConfig?.environment);
  });
  if (checkouts.length === 0) return null;
  return (
    <SettingsSection id="project-memory" title={gt("Project memory")}>
      {checkouts.map((member) => (
        <CheckoutProjectMemory
          key={member.physicalProjectKey}
          member={member}
          showMachineLabel={checkouts.length > 1}
        />
      ))}
    </SettingsSection>
  );
}

function CheckoutProjectMemory({
  member,
  showMachineLabel,
}: {
  readonly member: SidebarProjectGroupMember;
  readonly showMachineLabel: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const environmentId = member.environmentId;
  const { environments } = useEnvironments();
  const environment = environments.find((entry) => entry.environmentId === environmentId);
  const isConnected = environment?.connection.phase === "connected";
  const canEdit = useAtomValue(projectEnvironment.setMemory.permissionAtom(environmentId));

  const memoryQuery = useEnvironmentQuery(
    projectEnvironment.getMemory({
      environmentId,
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
      environmentId,
      input: { projectId: member.id, content: nextContent },
    });
    setIsSaving(false);
    if (result._tag === "Success") {
      setDraft(null);
      toastManager.add({
        type: "success",
        title:
          nextContent.trim().length === 0
            ? gt("Project memory cleared")
            : gt("Project memory saved"),
      });
    } else if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Failed to save project memory"),
          description: thrownErrorMessage(squashAtomCommandFailure(result), messages) ?? undefined,
        }),
      );
    }
  };

  return (
    <div className="flex flex-col gap-3 px-4 py-3.5">
      <div className="flex flex-col gap-1">
        {showMachineLabel ? (
          <p className="text-xs font-medium text-foreground">
            {member.environmentLabel ?? environmentId} · {member.workspaceRoot}
          </p>
        ) : null}
        <p className="text-xs text-muted-foreground">
          <T>
            Curated notes injected at the start of every session in this project and in Super
            Projects that attach it. Agents can also update this note automatically. Do not store
            secrets or tokens.
          </T>
        </p>
      </div>
      <Textarea
        rows={6}
        value={value}
        disabled={!canEdit || !isConnected || isSaving || memoryQuery.isPending}
        aria-label={gt("Project memory notes")}
        aria-invalid={isOverLimit || undefined}
        placeholder={gt(
          "Architecture conventions, build/test commands, deployment order, or key invariants...",
        )}
        onChange={(event) => setDraft(event.target.value)}
      />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-3 text-xs">
          <span className={isOverLimit ? "font-medium text-destructive" : "text-muted-foreground"}>
            <T>
              <Var>{charCount.toLocaleString()}</Var> / <Var>{maxChars.toLocaleString()}</Var>{" "}
              characters
            </T>
          </span>
          {memoryQuery.data?.updatedBy ? (
            <span className="text-muted-foreground">
              {memoryQuery.data.updatedBy === "agent"
                ? gt("Last updated by agent")
                : gt("Last updated by you")}
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-2">
          {savedContent.length > 0 ? (
            <Button
              size="sm"
              variant="outline"
              disabled={!canEdit || !isConnected || isSaving}
              onClick={() => void persist("")}
            >
              <T>Clear</T>
            </Button>
          ) : null}
          {isDirty ? (
            <Button size="sm" variant="outline" disabled={isSaving} onClick={() => setDraft(null)}>
              <T>Discard</T>
            </Button>
          ) : null}
          <Button
            size="sm"
            disabled={!canEdit || !isConnected || !isDirty || isOverLimit || isSaving}
            onClick={() => void persist(value)}
          >
            {isSaving ? <T>Saving…</T> : <T>Save</T>}
          </Button>
        </div>
      </div>
    </div>
  );
}
