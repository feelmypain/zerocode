import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef, scopeThreadRef } from "@zerocode/client-runtime/environment";
import {
  buildCreateProjectActionAnswer,
  buildOrganizeSuperProjectAnswer,
  canConfirmCreateProjectAction,
  canConfirmOrganizeSuperProject,
  initialCreateProjectActionForm,
  initialOrganizeSuperProjectForm,
  makeOrganizeSuperProjectPrimary,
  projectActionRequestDisplay,
  projectActionRequestFailureMessage,
  projectActionRequestHeadline,
  switchOrganizeSuperProjectMode,
  toggleOrganizeSuperProject,
  visibleOrganizeSuperProjectForm,
  type ProjectActionRequestItem,
} from "@zerocode/client-runtime/project-action-request";
import { isScratchProject } from "@zerocode/client-runtime/state/projects";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@zerocode/client-runtime/state/runtime";
import {
  THREAD_MANAGED_PROJECTS_MAX,
  type EnvironmentId,
  type OrchestrationV2ProjectedTurnItem,
  type ProjectActionRequestAnswerInput,
  type ProjectId,
} from "@zerocode/contracts";
import { newProjectFolderName } from "@zerocode/shared/path";
import { T, useGT, useMessages } from "gt-react-native";
import { useRef, useState, type ReactNode } from "react";
import { Pressable, ScrollView, View, type ColorValue } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { Sheet } from "../../components/ui/Sheet";
import { useUiStyle } from "../../components/ui/uiStyleContext";
import {
  useEnvironmentServerConfig,
  useProject,
  useProjects,
  useThreadShell,
} from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { cn } from "../../lib/cn";
import { SettingsSection } from "../settings/components/SettingsSection";

function actionSymbol(actionKind: ProjectActionRequestItem["actionKind"]): AppSymbolName {
  switch (actionKind) {
    case "create_project":
      return "folder.badge.plus";
    case "delete_project":
      return "trash";
    case "organize_super_project":
      return "square.grid.2x2";
  }
}

export function ProjectActionRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
  readonly iconColor: ColorValue;
}) {
  const m = useMessages();
  const { item, visibility } = props.projectedItem;
  const primaryId =
    item.type === "project_action_request" && item.actionKind === "organize_super_project"
      ? (item.resultPrimaryProjectId ?? item.proposedPrimaryProjectId)
      : undefined;
  const primary = useProject(primaryId ? scopeProjectRef(props.environmentId, primaryId) : null);
  if (item.type !== "project_action_request") return null;

  const display = projectActionRequestDisplay(
    item,
    visibility,
    m,
    primary?.isScratch ? primary.id : null,
  );
  const headline = projectActionRequestHeadline(item, m);

  if (display.kind === "pending") {
    return <PendingProjectActionCard environmentId={props.environmentId} item={item} />;
  }

  const icon: AppSymbolName =
    display.kind === "pending-elsewhere"
      ? actionSymbol(item.actionKind)
      : display.outcome === "approved"
        ? "checkmark"
        : "minus";

  return (
    <View className="mb-3 min-h-9 flex-row items-center gap-2 px-1">
      <SymbolView name={icon} size={13} tintColor={props.iconColor} type="monochrome" />
      <Text className="flex-1 font-sans text-sm text-foreground-muted" numberOfLines={2}>
        {headline} · {display.label}
      </Text>
    </View>
  );
}

function PendingProjectActionCard(props: {
  readonly environmentId: EnvironmentId;
  readonly item: ProjectActionRequestItem;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, item } = props;
  const [open, setOpen] = useState(false);
  const [declining, setDeclining] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const answer = useAtomCommand(serverEnvironment.answerProjectActionRequest, {
    label: "decline project action request",
    reportFailure: false,
    reportDefect: false,
  });
  const canAnswer = useAtomValue(
    serverEnvironment.answerProjectActionRequest.permissionAtom(environmentId),
  );

  const headline = projectActionRequestHeadline(item, m);
  const decline = async () => {
    setDeclining(true);
    setError(null);
    const result = await answer({
      environmentId,
      input: {
        threadId: item.threadId,
        turnItemId: item.id,
        answer: { type: "decline" },
      },
    }).finally(() => setDeclining(false));
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setError(projectActionRequestFailureMessage(squashAtomCommandFailure(result), m));
    }
  };

  const primaryButtonLabel =
    item.actionKind === "create_project"
      ? gt("Review & create…")
      : item.actionKind === "delete_project"
        ? gt("Review delete…")
        : gt("Review Super Project…");

  return (
    <View className="mb-3 gap-3 rounded-2xl border border-border bg-card-alt p-4">
      <View className="gap-1">
        <View className="flex-row items-center gap-2">
          <SymbolView
            name={actionSymbol(item.actionKind)}
            size={16}
            tintColorClassName={
              item.actionKind === "delete_project" ? "accent-danger-foreground" : "accent-icon"
            }
            type="monochrome"
          />
          <Text className="flex-1 font-zerocode-bold text-base text-foreground">{headline}</Text>
        </View>
        {item.reason?.trim() ? (
          <Text className="font-sans text-sm leading-5 text-foreground-muted">{item.reason}</Text>
        ) : null}
        {item.actionKind === "delete_project" && item.targetWorkspaceRoot ? (
          <Text className="font-mono text-xs text-foreground-muted" numberOfLines={2}>
            {item.targetWorkspaceRoot}
          </Text>
        ) : null}
      </View>

      {error !== null ? (
        <Text
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          className="font-sans text-sm text-danger-foreground"
        >
          {error}
        </Text>
      ) : null}

      {canAnswer ? (
        <>
          <Button
            label={primaryButtonLabel}
            disabled={declining}
            onPress={() => setOpen(true)}
            tone={item.actionKind === "delete_project" ? "danger" : "primary"}
            fullWidth
          />
          <View className="flex-row justify-end">
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ disabled: declining }}
              disabled={declining}
              hitSlop={8}
              className="px-1 py-1 active:opacity-60 disabled:opacity-50"
              onPress={() => void decline()}
            >
              <Text className="font-sans text-xs text-foreground-muted">{gt("Cancel")}</Text>
            </Pressable>
          </View>
        </>
      ) : (
        <Text className="font-sans text-xs text-foreground-muted">
          <T>Only a session that can operate threads here can answer this.</T>
        </Text>
      )}

      {open ? (
        <ProjectActionSheet
          environmentId={environmentId}
          item={item}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </View>
  );
}

interface ActionSheetProps {
  readonly environmentId: EnvironmentId;
  readonly item: ProjectActionRequestItem;
  readonly isSubagentThread: boolean;
  readonly threadPrimaryProjectId: ProjectId | undefined;
  readonly onClose: () => void;
}

function ProjectActionSheet(props: {
  readonly environmentId: EnvironmentId;
  readonly item: ProjectActionRequestItem;
  readonly onClose: () => void;
}) {
  const thread = useThreadShell(scopeThreadRef(props.environmentId, props.item.threadId));
  const sheetProps: ActionSheetProps = {
    environmentId: props.environmentId,
    item: props.item,
    isSubagentThread: thread?.lineage?.relationshipToParent === "subagent",
    threadPrimaryProjectId: thread?.projectId,
    onClose: props.onClose,
  };
  switch (props.item.actionKind) {
    case "create_project":
      return <CreateProjectActionSheet {...sheetProps} />;
    case "delete_project":
      return <DeleteProjectActionSheet {...sheetProps} />;
    case "organize_super_project":
      return <OrganizeSuperProjectSheet {...sheetProps} />;
  }
}

function useSheetSubmission(
  environmentId: EnvironmentId,
  item: ProjectActionRequestItem,
  onClose: () => void,
) {
  const m = useMessages();
  const answer = useAtomCommand(serverEnvironment.answerProjectActionRequest, {
    label: "answer project action request",
    reportFailure: false,
    reportDefect: false,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);

  const submit = async (payload: ProjectActionRequestAnswerInput["answer"]) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    const result = await answer({
      environmentId,
      input: {
        threadId: item.threadId,
        turnItemId: item.id,
        answer: payload,
      },
    });
    inFlight.current = false;
    setBusy(false);
    if (result._tag === "Success") {
      onClose();
    } else if (!isAtomCommandInterrupted(result)) {
      setError(projectActionRequestFailureMessage(squashAtomCommandFailure(result), m));
    }
  };

  return {
    busy,
    error,
    clearError: () => setError(null),
    submit,
  };
}

function ProjectActionSheetShell(props: {
  readonly title: string;
  readonly reason?: string | undefined;
  readonly confirmLabel: string;
  readonly confirmTone?: "primary" | "danger";
  readonly canConfirm: boolean;
  readonly busy: boolean;
  readonly error: string | null;
  readonly onConfirm: () => void;
  readonly onClose: () => void;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();

  return (
    <Sheet title={props.title} onClose={props.onClose} dismissDisabled={props.busy}>
      <ScrollView
        nestedScrollEnabled
        className="flex-1 bg-sheet-solid"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-5 p-5"
        contentContainerStyle={{ paddingBottom: insets.bottom + 20 }}
        keyboardShouldPersistTaps="handled"
      >
        {props.reason?.trim() ? (
          <Text className="font-sans text-sm leading-5 text-foreground-muted">{props.reason}</Text>
        ) : null}

        {props.children}

        {props.error !== null ? (
          <Text
            accessibilityRole="alert"
            accessibilityLiveRegion="polite"
            className="font-sans text-sm text-danger-foreground"
          >
            {props.error}
          </Text>
        ) : null}

        <Button
          label={props.confirmLabel}
          disabled={props.busy || !props.canConfirm}
          loading={props.busy}
          onPress={props.onConfirm}
          tone={props.confirmTone ?? "primary"}
          fullWidth
        />
        <Button
          label={gt("Close")}
          tone="secondary"
          disabled={props.busy}
          onPress={props.onClose}
          fullWidth
        />
      </ScrollView>
    </Sheet>
  );
}

function CreateProjectActionSheet(props: ActionSheetProps) {
  const { environmentId, item, isSubagentThread, onClose } = props;
  const gt = useGT();
  const submission = useSheetSubmission(environmentId, item, onClose);
  const [form, setForm] = useState(() => initialCreateProjectActionForm(item, isSubagentThread));

  const canConfirm = canConfirmCreateProjectAction(form);
  const managedFolderSlug = newProjectFolderName(form.title.trim() || "project");
  const managedRootPreview = item.managedProjectsRoot
    ? `${item.managedProjectsRoot}/${managedFolderSlug}`
    : `projects/${managedFolderSlug}`;

  return (
    <ProjectActionSheetShell
      title={form.attachToThread ? gt("Create subproject") : gt("Create project")}
      reason={item.reason}
      confirmLabel={
        submission.busy
          ? gt("Creating…")
          : form.attachToThread
            ? gt("Create & add")
            : gt("Create project")
      }
      canConfirm={canConfirm}
      busy={submission.busy}
      error={submission.error}
      onClose={onClose}
      onConfirm={() => {
        if (!canConfirm) return;
        void submission.submit(buildCreateProjectActionAnswer(form, isSubagentThread));
      }}
    >
      <View className="gap-2">
        <Text className="font-zerocode-medium text-xs text-foreground-muted">
          <T>Project name</T>
        </Text>
        <TextInput
          accessibilityLabel={gt("Project name")}
          placeholder={gt("e.g. mobile-api")}
          value={form.title}
          onChangeText={(value) => {
            setForm((prev) => ({ ...prev, title: value }));
            submission.clearError();
          }}
          editable={!submission.busy}
        />
      </View>

      <SettingsSection title={gt("Workspace folder")}>
        <ListChoiceRow
          label={gt("Let ZeroCode create it")}
          description={managedRootPreview}
          selected={form.workspaceMode === "managed"}
          disabled={submission.busy}
          onPress={() => {
            setForm((prev) => ({ ...prev, workspaceMode: "managed" }));
            submission.clearError();
          }}
        />
        <ListChoiceRow
          label={gt("Use a predefined folder")}
          description={gt("Register an existing directory or create one at a custom path")}
          selected={form.workspaceMode === "custom"}
          separated
          disabled={submission.busy}
          onPress={() => {
            setForm((prev) => ({ ...prev, workspaceMode: "custom" }));
            submission.clearError();
          }}
        />
      </SettingsSection>

      {form.workspaceMode === "custom" ? (
        <View className="gap-3">
          <TextInput
            accessibilityLabel={gt("Workspace path")}
            placeholder={gt("/path/to/project")}
            value={form.workspaceRoot}
            onChangeText={(value) => {
              setForm((prev) => ({ ...prev, workspaceRoot: value }));
              submission.clearError();
            }}
            editable={!submission.busy}
            autoCorrect={false}
            autoCapitalize="none"
            spellCheck={false}
          />
          <SettingsSection>
            <ListToggleRow
              label={gt("Create folder if it does not exist")}
              value={form.createIfMissing}
              disabled={submission.busy}
              onValueChange={(next) => setForm((prev) => ({ ...prev, createIfMissing: next }))}
            />
          </SettingsSection>
        </View>
      ) : null}

      {!isSubagentThread ? (
        <SettingsSection>
          <ListToggleRow
            label={gt("Add under this Super Project")}
            description={gt("Lists this project under the thread and gives the agent access to it")}
            value={form.attachToThread}
            disabled={submission.busy}
            onValueChange={(next) => setForm((prev) => ({ ...prev, attachToThread: next }))}
          />
        </SettingsSection>
      ) : null}
    </ProjectActionSheetShell>
  );
}

function DeleteProjectActionSheet(props: ActionSheetProps) {
  const { environmentId, item, onClose } = props;
  const gt = useGT();
  const submission = useSheetSubmission(environmentId, item, onClose);
  const [deleteFilesOnDisk, setDeleteFilesOnDisk] = useState(false);
  const canConfirm = item.targetProjectId !== undefined;

  return (
    <ProjectActionSheetShell
      title={gt("Delete project")}
      reason={item.reason}
      confirmLabel={submission.busy ? gt("Deleting…") : gt("Delete project")}
      confirmTone="danger"
      canConfirm={canConfirm}
      busy={submission.busy}
      error={submission.error}
      onClose={onClose}
      onConfirm={() => {
        if (!canConfirm) return;
        void submission.submit({ type: "approve_delete", deleteFilesOnDisk });
      }}
    >
      <View className="gap-1.5 rounded-2xl border border-border bg-grouped-card p-4">
        <Text className="font-zerocode-bold text-base text-foreground">
          {item.targetProjectTitle ?? item.targetProjectId}
        </Text>
        {item.targetWorkspaceRoot ? (
          <Text className="font-mono text-xs text-foreground-muted">
            {item.targetWorkspaceRoot}
          </Text>
        ) : null}
        {(item.targetThreadCount ?? 0) > 0 ? (
          <Text className="font-sans text-xs text-warning-foreground">
            {gt("{count, plural, one {{count} thread} other {{count} threads}}", {
              count: item.targetThreadCount ?? 0,
            })}
          </Text>
        ) : null}
      </View>

      <Text className="font-sans text-sm leading-5 text-foreground-muted">
        <T>
          Unregisters this project from ZeroCode and detaches it from Super Projects. Files on disk
          stay untouched unless you opt in below.
        </T>
      </Text>

      <SettingsSection>
        <ListToggleRow
          label={gt("Also permanently delete folder on disk")}
          description={
            deleteFilesOnDisk && item.targetWorkspaceRoot ? item.targetWorkspaceRoot : undefined
          }
          value={deleteFilesOnDisk}
          disabled={submission.busy}
          onValueChange={(next) => {
            setDeleteFilesOnDisk(next);
            submission.clearError();
          }}
        />
      </SettingsSection>
    </ProjectActionSheetShell>
  );
}

function OrganizeSuperProjectSheet(props: ActionSheetProps) {
  const { environmentId, item, isSubagentThread, threadPrimaryProjectId, onClose } = props;
  const gt = useGT();
  const projects = useProjects();
  const serverConfig = useEnvironmentServerConfig(environmentId);
  const { uiStyleTokens } = useUiStyle();
  const submission = useSheetSubmission(environmentId, item, onClose);
  const [draft, setForm] = useState(() => initialOrganizeSuperProjectForm(item, isSubagentThread));
  const scratchProjectId = projects.find(
    (project) =>
      project.environmentId === environmentId &&
      isScratchProject(project, serverConfig?.scratchWorkspaceRoot),
  )?.id;
  const form = visibleOrganizeSuperProjectForm(draft, scratchProjectId);

  const envProjects = projects.filter(
    (candidate) =>
      candidate.environmentId === environmentId &&
      candidate.archivedAt == null &&
      !isScratchProject(candidate, serverConfig?.scratchWorkspaceRoot),
  );
  const canConfirm = canConfirmOrganizeSuperProject(form);

  return (
    <ProjectActionSheetShell
      title={form.mode === "new_thread" ? gt("Create Super Project") : gt("Update Super Project")}
      reason={item.reason}
      confirmLabel={
        submission.busy
          ? gt("Applying…")
          : form.mode === "new_thread"
            ? gt("Create Super Project")
            : gt("Update Super Project")
      }
      canConfirm={canConfirm}
      busy={submission.busy}
      error={submission.error}
      onClose={onClose}
      onConfirm={() => {
        if (!canConfirm) return;
        void submission.submit(buildOrganizeSuperProjectAnswer(form));
      }}
    >
      <SettingsSection title={gt("Target")}>
        {!isSubagentThread ? (
          <ListChoiceRow
            label={gt("Update this thread")}
            selected={form.mode === "current_thread"}
            disabled={submission.busy}
            onPress={() => {
              setForm(
                switchOrganizeSuperProjectMode(
                  form,
                  "current_thread",
                  threadPrimaryProjectId,
                  item.proposedPrimaryProjectId,
                ),
              );
              submission.clearError();
            }}
          />
        ) : null}
        <ListChoiceRow
          label={gt("Create new Super Project")}
          selected={form.mode === "new_thread"}
          separated={!isSubagentThread}
          disabled={submission.busy}
          onPress={() => {
            setForm(
              switchOrganizeSuperProjectMode(
                form,
                "new_thread",
                threadPrimaryProjectId,
                item.proposedPrimaryProjectId,
              ),
            );
            submission.clearError();
          }}
        />
      </SettingsSection>

      <View className="gap-2">
        <Text className="font-zerocode-medium text-xs text-foreground-muted">
          <T>Super Project title</T>
        </Text>
        <TextInput
          accessibilityLabel={gt("Super Project title")}
          placeholder={gt("Super Project title")}
          value={form.title}
          onChangeText={(value) => {
            setForm({ ...form, title: value });
            submission.clearError();
          }}
          editable={!submission.busy}
        />
      </View>

      <SettingsSection title={gt("Projects")}>
        {envProjects.map((project, index) => {
          const isPrimary = project.id === form.primaryProjectId;
          const isChecked = isPrimary || form.managedProjectIds.includes(project.id);
          const atLimit =
            !isChecked && form.managedProjectIds.length >= THREAD_MANAGED_PROJECTS_MAX;
          return (
            <Pressable
              key={project.id}
              accessibilityRole="checkbox"
              accessibilityState={{
                checked: isChecked,
                disabled: submission.busy || isPrimary || atLimit,
              }}
              disabled={submission.busy || isPrimary || atLimit}
              onPress={() => setForm(toggleOrganizeSuperProject(form, project.id))}
              className={
                index > 0
                  ? "flex-row items-center gap-3 border-t border-border-subtle bg-grouped-card px-4 py-3 active:opacity-70"
                  : "flex-row items-center gap-3 bg-grouped-card px-4 py-3 active:opacity-70"
              }
            >
              <View className="min-w-0 flex-1 gap-0.5">
                <Text className="font-sans text-base text-foreground" numberOfLines={1}>
                  {project.title}
                </Text>
                <Text className="font-mono text-xs text-foreground-muted" numberOfLines={1}>
                  {project.workspaceRoot}
                </Text>
              </View>
              {isPrimary ? (
                <Text className="font-zerocode-medium text-xs text-foreground-muted">
                  <T>Primary</T>
                </Text>
              ) : form.mode === "new_thread" && isChecked ? (
                <Pressable
                  accessibilityRole="button"
                  disabled={submission.busy}
                  hitSlop={8}
                  onPress={(event) => {
                    event.stopPropagation();
                    setForm(makeOrganizeSuperProjectPrimary(form, project.id));
                  }}
                  className={cn(
                    "bg-subtle px-2.5 py-1 active:opacity-70",
                    !uiStyleTokens.flatSurface && "rounded-full",
                  )}
                  style={
                    uiStyleTokens.flatSurface
                      ? { borderRadius: uiStyleTokens.controlRadius }
                      : undefined
                  }
                >
                  <Text className="font-zerocode-medium text-xs text-foreground">
                    <T>Make primary</T>
                  </Text>
                </Pressable>
              ) : null}
              {isChecked ? (
                <SymbolView
                  name="checkmark"
                  size={16}
                  tintColorClassName="accent-primary-text"
                  type="monochrome"
                  weight="semibold"
                />
              ) : null}
            </Pressable>
          );
        })}
      </SettingsSection>
    </ProjectActionSheetShell>
  );
}
