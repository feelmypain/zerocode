import { useAtomValue } from "@effect/atom-react";
import type { MenuAction } from "@react-native-menu/menu";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { scopeThreadRef, scopedThreadKey } from "@zerocode/client-runtime/environment";
import { errorDisplayMessage } from "@zerocode/client-runtime/errors";
import { isScratchProject } from "@zerocode/client-runtime/state/projects";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@zerocode/client-runtime/state/runtime";
import type { EnvironmentProject } from "@zerocode/client-runtime/state/shell";
import {
  AuthOrchestrationOperateScope,
  EDITORS,
  normalizeManagedProjectIds,
  THREAD_MANAGED_PROJECTS_MAX,
  type EditorId,
  type EnvironmentId,
  type FileManagerRevealKind,
  type OrchestrationProjectShell,
  type ProjectId,
  type ThreadId,
} from "@zerocode/contracts";
import { foldSearchQuery } from "@zerocode/shared/paletteSearch";
import * as Haptics from "expo-haptics";
import { msg, T, useGT, useMessages } from "gt-react-native";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Platform, Pressable, View } from "react-native";
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";

import { ProjectFavicon } from "../../components/ProjectFavicon";
import { AppBar } from "../../components/ui/AppBar";
import type { AppBarSearch } from "../../components/ui/AppBar.types";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SelectionRow } from "../../components/ui/SelectionRow";
import { Toast } from "../../components/ui/Toast";
import { READABLE_WIDTH_STYLE } from "../../components/ui/listMetrics";
import { useSearchToolbarInset, useUnadjustedBottomInset } from "../../components/ui/useBarInset";
import { m, type MessageResolver } from "../../i18n/messages";
import { cn } from "../../lib/cn";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useEnvironmentServerConfig, useProjects, useThreadShell } from "../../state/entities";
import { useEnvironmentScope } from "../../state/session";
import { shellEnvironment } from "../../state/shell";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";

export const THREAD_MANAGED_PROJECTS_VISIBLE = 4;

const EMPTY_EDITORS: ReadonlyArray<EditorId> = [];
const EDITOR_LABELS = new Map<EditorId, string>(EDITORS.map((editor) => [editor.id, editor.label]));

export function resolveHostEditorLabel(
  editorId: EditorId,
  fileManagerKind?: FileManagerRevealKind,
  resolve: MessageResolver = m,
): string {
  if (editorId === "file-manager") {
    switch (fileManagerKind) {
      case "finder":
        return resolve(msg("Finder"));
      case "file-explorer":
        return resolve(msg("File Explorer"));
      case "files":
        return resolve(msg("Files"));
      default:
        return resolve(msg("File Manager"));
    }
  }
  return (
    EDITOR_LABELS.get(editorId) ?? resolve(msg("Editor", { $context: "noun, a code editor app" }))
  );
}

export type ThreadManagedProjectsRouteParams = {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
};

export interface ManagedProjectCandidate {
  readonly projectId: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string | null;
  readonly project: EnvironmentProject | null;
  readonly selected: boolean;
  readonly archived: boolean;
  readonly missing: boolean;
}

export interface ManagedProjectCandidateGroups {
  readonly attached: ReadonlyArray<ManagedProjectCandidate>;
  readonly available: ReadonlyArray<ManagedProjectCandidate>;
  readonly selectedIds: ReadonlyArray<ProjectId>;
  readonly atLimit: boolean;
}

import { canThreadManageProjects } from "./thread-managed-projects-eligibility";
import {
  SUPER_PROJECT_CHEVRON_TIMING,
  SUPER_PROJECT_DISCLOSURE_ENTER,
  SUPER_PROJECT_DISCLOSURE_EXIT,
  SUPER_PROJECT_DISCLOSURE_LAYOUT,
} from "./threadListAnimations";

export { canThreadManageProjects };

export function toggleManagedProjectSelection(input: {
  readonly currentIds: ReadonlyArray<ProjectId>;
  readonly primaryProjectId: ProjectId;
  readonly targetProjectId: ProjectId;
}): Array<ProjectId> | null {
  const current = normalizeManagedProjectIds(input.currentIds, input.primaryProjectId);
  if (input.targetProjectId === input.primaryProjectId) {
    return null;
  }
  if (current.includes(input.targetProjectId)) {
    return current.filter((projectId) => projectId !== input.targetProjectId);
  }
  if (current.length >= THREAD_MANAGED_PROJECTS_MAX) {
    return null;
  }
  return [...current, input.targetProjectId];
}

function matchesProjectSearch(candidate: ManagedProjectCandidate, foldedQuery: string): boolean {
  if (foldedQuery.length === 0) return true;
  if (foldSearchQuery(candidate.title).includes(foldedQuery)) return true;
  if (
    candidate.workspaceRoot !== null &&
    foldSearchQuery(candidate.workspaceRoot).includes(foldedQuery)
  ) {
    return true;
  }
  return foldSearchQuery(String(candidate.projectId)).includes(foldedQuery);
}

export function buildManagedProjectCandidates(input: {
  readonly primaryProjectId: ProjectId;
  readonly managedProjectIds: ReadonlyArray<ProjectId>;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly query: string;
}): ManagedProjectCandidateGroups {
  const selectedIds = normalizeManagedProjectIds(input.managedProjectIds, input.primaryProjectId);
  const selectedSet = new Set(selectedIds);
  const projectById = new Map(input.projects.map((project) => [project.id, project] as const));
  const foldedQuery = foldSearchQuery(input.query);

  const attached: ManagedProjectCandidate[] = selectedIds
    .map((projectId) => {
      const project = projectById.get(projectId) ?? null;
      return {
        projectId,
        title: project?.title ?? String(projectId),
        workspaceRoot: project?.workspaceRoot ?? null,
        project,
        selected: true,
        archived: project?.archivedAt != null,
        missing: project === null,
      };
    })
    .filter((candidate) => matchesProjectSearch(candidate, foldedQuery));

  const availableProjects = input.projects
    .filter(
      (project) =>
        project.id !== input.primaryProjectId &&
        !selectedSet.has(project.id) &&
        project.archivedAt == null &&
        project.isScratch !== true,
    )
    .sort((left, right) => {
      const leftPinned = left.pinnedAt != null ? 1 : 0;
      const rightPinned = right.pinnedAt != null ? 1 : 0;
      if (leftPinned !== rightPinned) return rightPinned - leftPinned;
      return left.title.localeCompare(right.title, undefined, { sensitivity: "base" });
    });

  const available: ManagedProjectCandidate[] = availableProjects
    .map((project) => ({
      projectId: project.id,
      title: project.title,
      workspaceRoot: project.workspaceRoot,
      project,
      selected: false,
      archived: false,
      missing: false,
    }))
    .filter((candidate) => matchesProjectSearch(candidate, foldedQuery));

  return {
    attached,
    available,
    selectedIds,
    atLimit: selectedIds.length >= THREAD_MANAGED_PROJECTS_MAX,
  };
}

export function formatManagedProjectsSummary(
  input: {
    readonly primaryProjectId: ProjectId;
    readonly managedProjectIds: ReadonlyArray<ProjectId>;
    readonly projectById?: ReadonlyMap<ProjectId, Pick<OrchestrationProjectShell, "title">>;
  },
  resolve: MessageResolver = m,
): string {
  const selectedIds = normalizeManagedProjectIds(input.managedProjectIds, input.primaryProjectId);
  if (selectedIds.length === 0) {
    return resolve(msg("None", { $context: "no managed projects attached" }));
  }
  if (selectedIds.length === 1) {
    const title = input.projectById?.get(selectedIds[0]!)?.title;
    if (title) return title;
  }
  return resolve(
    msg("{count, plural, one {{count} project} other {{count} projects}}", {
      count: selectedIds.length,
    }),
  );
}

function candidateSubtitle(
  candidate: ManagedProjectCandidate,
  resolve: MessageResolver,
): string | undefined {
  if (candidate.missing) {
    return resolve(msg("Unavailable project"));
  }
  if (candidate.archived) {
    return candidate.workspaceRoot
      ? resolve(msg("Archived · {path}", { path: candidate.workspaceRoot }))
      : resolve(msg("Archived", { $context: "project status" }));
  }
  return candidate.workspaceRoot ?? undefined;
}

function OpenOnHostMenu(props: {
  readonly targetTitle: string;
  readonly availableEditors: ReadonlyArray<EditorId>;
  readonly fileManagerKind?: FileManagerRevealKind;
  readonly onSelectEditor: (editor: EditorId) => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const actions: MenuAction[] = props.availableEditors.map((editorId) => ({
    id: editorId,
    title: resolveHostEditorLabel(editorId, props.fileManagerKind, resolve),
  }));
  const accessibilityLabel = gt("Open {project} on host in…", { project: props.targetTitle });

  return (
    <Menu
      title={gt("Open on host in…")}
      accessibilityLabel={accessibilityLabel}
      actions={actions}
      onPressAction={({ nativeEvent }) => {
        const editor = props.availableEditors.find((candidate) => candidate === nativeEvent.event);
        if (editor) props.onSelectEditor(editor);
      }}
    >
      <View
        accessible
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        className="mr-3 flex-row items-center gap-1 rounded-lg bg-subtle px-2.5 py-1.5"
      >
        <SymbolView
          name="arrow.up.right"
          size={13}
          tintColorClassName="accent-icon"
          type="monochrome"
          weight="medium"
        />
        <Text className="text-xs font-zerocode-medium text-foreground-secondary">
          <T>Open</T>
        </Text>
      </View>
    </Menu>
  );
}

function ManagedProjectsOverflowChevron(props: { readonly expanded: boolean }) {
  const rotation = useSharedValue(props.expanded ? 180 : 0);

  // oxlint-disable-next-line zerocode/no-unreasoned-state-sync -- drives the chevron's Reanimated rotation value when the expanded state changes
  useLayoutEffect(() => {
    rotation.set(withTiming(props.expanded ? 180 : 0, SUPER_PROJECT_CHEVRON_TIMING));
  }, [props.expanded, rotation]);

  const rotationStyle = useAnimatedStyle(() => ({
    transform: [{ rotate: `${rotation.value}deg` }],
  }));

  return (
    <Animated.View
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      pointerEvents="none"
      style={[{ width: 12, height: 12 }, rotationStyle]}
    >
      <SymbolView
        name="chevron.down"
        size={12}
        tintColorClassName="accent-icon-muted"
        type="monochrome"
      />
    </Animated.View>
  );
}

function ProjectCandidateRow(props: {
  readonly environmentId: EnvironmentId;
  readonly candidate: ManagedProjectCandidate;
  readonly disabled: boolean;
  readonly isFirst: boolean;
  readonly isLast: boolean;
  readonly onPress: () => void;
  readonly openInHost?: {
    readonly availableEditors: ReadonlyArray<EditorId>;
    readonly fileManagerKind?: FileManagerRevealKind;
    readonly onSelectEditor: (editor: EditorId) => void;
  };
}) {
  const resolve = useMessages();
  const { candidate, openInHost } = props;
  const leading = candidate.project ? (
    <ProjectFavicon
      environmentId={props.environmentId}
      projectTitle={candidate.project.title}
      workspaceRoot={candidate.project.workspaceRoot}
      faviconPath={candidate.project.faviconPath}
      projectIcon={candidate.project.projectIcon}
      size={22}
    />
  ) : (
    <SymbolView name="folder" size={18} tintColorClassName="accent-icon-muted" type="monochrome" />
  );

  if (!openInHost) {
    return (
      <SelectionRow
        role="checkbox"
        title={candidate.title}
        subtitle={candidateSubtitle(candidate, resolve)}
        selected={candidate.selected}
        disabled={props.disabled}
        isFirst={props.isFirst}
        isLast={props.isLast}
        leading={leading}
        onPress={props.onPress}
      />
    );
  }

  return (
    <View
      className={cn(
        "flex-row items-center overflow-hidden bg-grouped-card",
        props.isFirst && (Platform.OS === "android" ? "rounded-t-[28px]" : "rounded-t-2xl"),
        props.isLast && (Platform.OS === "android" ? "rounded-b-[28px]" : "rounded-b-2xl"),
        !props.isLast && Platform.OS !== "android" && "border-b border-border-subtle",
      )}
    >
      <View className="min-w-0 flex-1">
        <SelectionRow
          role="checkbox"
          title={candidate.title}
          subtitle={candidateSubtitle(candidate, resolve)}
          selected={candidate.selected}
          disabled={props.disabled}
          isFirst={false}
          isLast
          leading={leading}
          onPress={props.onPress}
        />
      </View>
      <OpenOnHostMenu
        targetTitle={candidate.title}
        availableEditors={openInHost.availableEditors}
        fileManagerKind={openInHost.fileManagerKind}
        onSelectEditor={openInHost.onSelectEditor}
      />
    </View>
  );
}

export function ThreadManagedProjectsView(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly presentation: "sheet" | "push";
  readonly onClose?: () => void;
  readonly onBack?: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const [query, setQuery] = useState("");
  const [expandedThreadKey, setExpandedThreadKey] = useState<string | null>(null);
  const [toastState, setToastState] = useState<{
    readonly id: number;
    readonly tone: "success" | "danger";
    readonly message: string;
    readonly description?: string;
  } | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const nextToastIdRef = useRef(0);
  // oxlint-disable-next-line zerocode/no-unreasoned-state-sync -- clears the toast auto-dismiss timer on unmount
  useEffect(
    () => () => {
      if (toastTimerRef.current !== null) clearTimeout(toastTimerRef.current);
    },
    [],
  );
  const threadRef = scopeThreadRef(props.environmentId, props.threadId);
  const threadKey = scopedThreadKey(threadRef);
  const thread = useThreadShell(threadRef);
  const serverConfig = useEnvironmentServerConfig(props.environmentId);
  const allProjects = useProjects();
  const environmentProjects = allProjects.filter(
    (project) => project.environmentId === props.environmentId,
  );
  const canOperate = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const canOpenInEditor = useAtomValue(
    shellEnvironment.openInEditor.permissionAtom(props.environmentId),
  );
  const setManagedProjects = useAtomCommand(threadEnvironment.setManagedProjects, {
    reportFailure: false,
  });
  const openInEditor = useAtomCommand(shellEnvironment.openInEditor, {
    reportFailure: false,
  });

  const dismissToast = () => {
    if (toastTimerRef.current !== null) {
      clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
    setToastState(null);
  };

  const showToast = (next: {
    readonly tone: "success" | "danger";
    readonly message: string;
    readonly description?: string;
  }) => {
    if (toastTimerRef.current !== null) clearTimeout(toastTimerRef.current);
    const id = ++nextToastIdRef.current;
    setToastState({ id, ...next });
    toastTimerRef.current = setTimeout(
      () => {
        toastTimerRef.current = null;
        setToastState((current) => (current?.id === id ? null : current));
      },
      next.tone === "danger" ? 5_000 : 3_500,
    );
  };

  const search: AppBarSearch = {
    value: query,
    onChangeText: setQuery,
    placeholder: gt("Find a project"),
    clearAccessibilityLabel: gt("Clear project search"),
    mode: "inline",
    compactToolbar: true,
  };
  const searchToolbarInset = useSearchToolbarInset(search);
  const bottomInset = useUnadjustedBottomInset();

  const barNavigationProps =
    props.presentation === "push"
      ? { onBack: props.onBack }
      : {
          onClose: props.onClose,
          closeAccessibilityLabel: gt("Close managed projects"),
        };

  if (thread === null) {
    return (
      <View className="flex-1 bg-sheet" collapsable={false}>
        <AppBar title={gt("Managed projects")} {...barNavigationProps} hideBottomBorder />
        <ScreenContent>
          <View className="flex-1 items-center justify-center px-6">
            <Text className="text-center text-sm text-foreground-muted">
              <T>This thread is no longer available.</T>
            </Text>
          </View>
        </ScreenContent>
      </View>
    );
  }

  const canManage = canThreadManageProjects(thread);
  const canEdit = canOperate && canManage;
  const primaryProject =
    environmentProjects.find((project) => project.id === thread.projectId) ?? null;
  const availableEditors = serverConfig?.availableEditors ?? EMPTY_EDITORS;
  const fileManagerKind = serverConfig?.shellRevealInFileManagerKind;
  const scratchWorkspaceRoot = serverConfig?.scratchWorkspaceRoot;
  const canShowOpenIn = canOpenInEditor && availableEditors.length > 0;
  const primaryIsScratch =
    primaryProject !== null &&
    (primaryProject.isScratch === true || isScratchProject(primaryProject, scratchWorkspaceRoot));
  const primaryOpenInCwd = primaryProject
    ? thread.worktreePath?.trim() || primaryProject.workspaceRoot?.trim() || null
    : null;
  const canOpenPrimaryInEditor =
    canShowOpenIn && primaryProject !== null && !primaryIsScratch && primaryOpenInCwd !== null;
  const { attached, available, selectedIds, atLimit } = buildManagedProjectCandidates({
    primaryProjectId: thread.projectId,
    managedProjectIds: thread.managedProjectIds,
    projects: environmentProjects,
    query,
  });
  const hasSearch = query.trim().length > 0;
  const showAllAttached = hasSearch || expandedThreadKey === threadKey;
  const initialAttached = hasSearch ? attached : attached.slice(0, THREAD_MANAGED_PROJECTS_VISIBLE);
  const overflowAttached = hasSearch ? [] : attached.slice(THREAD_MANAGED_PROJECTS_VISIBLE);
  const overflowAttachedCount = overflowAttached.length;

  const handleOpenInEditor = async (cwd: string, editor: EditorId, targetTitle: string) => {
    if (!canShowOpenIn) return;
    void Haptics.selectionAsync();
    const editorLabel = resolveHostEditorLabel(editor, fileManagerKind, resolve);
    const result = await openInEditor({
      environmentId: props.environmentId,
      input: { cwd, editor },
    });
    if (result._tag === "Success") {
      showToast({
        tone: "success",
        message: gt("Opened {project} in {editor}", {
          project: targetTitle,
          editor: editorLabel,
        }),
      });
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      showToast({
        tone: "danger",
        message: gt("Could not open {project} in {editor}", {
          project: targetTitle,
          editor: editorLabel,
        }),
        description: errorDisplayMessage(error, resolve) ?? gt("Try again."),
      });
    }
  };

  const applyManagedProjects = async (nextIds: ReadonlyArray<ProjectId>) => {
    if (!canEdit) return;
    void Haptics.selectionAsync();
    const result = await setManagedProjects({
      environmentId: props.environmentId,
      input: {
        threadId: props.threadId,
        managedProjectIds: [...nextIds],
      },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      Dialog.alert(
        gt("Could not update managed projects"),
        errorDisplayMessage(error, resolve) ?? gt("Try again."),
      );
    }
  };

  const handleToggle = (projectId: ProjectId) => {
    const nextIds = toggleManagedProjectSelection({
      currentIds: thread.managedProjectIds,
      primaryProjectId: thread.projectId,
      targetProjectId: projectId,
    });
    if (nextIds === null) return;
    void applyManagedProjects(nextIds);
  };

  const handleRemoveAll = () => {
    if (selectedIds.length === 0) return;
    void applyManagedProjects([]);
  };

  const notice = !canManage
    ? thread.ephemeral === true
      ? gt("Ephemeral chats cannot manage additional projects.")
      : gt("Subagent threads cannot manage additional projects.")
    : !canOperate
      ? gt("This connection cannot change managed projects.")
      : atLimit
        ? gt("Limit reached ({max} additional projects). Remove one to add another.", {
            max: THREAD_MANAGED_PROJECTS_MAX,
          })
        : null;

  return (
    <View className="flex-1 bg-sheet" collapsable={false}>
      <AppBar
        title={gt("Managed projects")}
        subtitle={gt("{count} / {max} attached", {
          count: selectedIds.length,
          max: THREAD_MANAGED_PROJECTS_MAX,
        })}
        {...barNavigationProps}
        search={search}
        hideBottomBorder
      />
      <ScreenContent>
        <NativeScrollView
          alwaysBounceVertical={false}
          automaticallyAdjustsScrollIndicatorInsets
          automaticallyAdjustKeyboardInsets={Platform.OS === "ios"}
          className="flex-1 bg-sheet android:bg-sheet-solid"
          style={READABLE_WIDTH_STYLE}
          contentInsetAdjustmentBehavior="automatic"
          keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
          contentContainerStyle={{
            paddingHorizontal: 16,
            paddingTop: 12,
            paddingBottom: bottomInset + searchToolbarInset + 20,
          }}
        >
          <View className="gap-1 px-1 pb-4">
            <Text className="text-sm text-foreground-muted">
              <T>
                Attach other projects in this environment so this thread can inspect and edit their
                repositories alongside the primary project.
              </T>
            </Text>
            {notice ? (
              <Text className="pt-1 text-xs font-zerocode-medium text-warning-foreground">
                {notice}
              </Text>
            ) : null}
          </View>

          {primaryProject ? (
            <View className="mb-5">
              <Text className="px-1 pb-2 text-sm font-zerocode-medium text-foreground-muted">
                <T>Primary project</T>
              </Text>
              <View
                className={cn(
                  "min-h-14 flex-row items-center gap-3 overflow-hidden bg-grouped-card py-3 pl-4",
                  Platform.OS === "android" ? "rounded-[28px]" : "rounded-2xl",
                  !canOpenPrimaryInEditor && "pr-4",
                )}
              >
                <ProjectFavicon
                  environmentId={props.environmentId}
                  projectTitle={primaryProject.title}
                  workspaceRoot={primaryProject.workspaceRoot}
                  faviconPath={primaryProject.faviconPath}
                  projectIcon={primaryProject.projectIcon}
                  size={22}
                />
                <View className="min-w-0 flex-1 gap-0.5">
                  <View className="flex-row items-center gap-1.5">
                    <Text
                      className="shrink text-base font-zerocode-medium text-foreground"
                      numberOfLines={1}
                    >
                      {primaryProject.title}
                    </Text>
                    <View className="rounded bg-subtle px-1.5 py-0.5">
                      <Text className="text-2xs font-zerocode-medium text-foreground-muted">
                        <T>Primary</T>
                      </Text>
                    </View>
                  </View>
                  {primaryOpenInCwd ? (
                    <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                      {primaryOpenInCwd}
                    </Text>
                  ) : null}
                </View>
                {canOpenPrimaryInEditor && primaryOpenInCwd ? (
                  <OpenOnHostMenu
                    targetTitle={primaryProject.title}
                    availableEditors={availableEditors}
                    fileManagerKind={fileManagerKind}
                    onSelectEditor={(editor) =>
                      void handleOpenInEditor(primaryOpenInCwd, editor, primaryProject.title)
                    }
                  />
                ) : null}
              </View>
            </View>
          ) : null}

          {attached.length > 0 ? (
            <Animated.View layout={SUPER_PROJECT_DISCLOSURE_LAYOUT} className="mb-5">
              <View className="flex-row items-center justify-between px-1 pb-2">
                <Text className="text-sm font-zerocode-medium text-foreground-muted">
                  {gt("Attached ({count})", { count: selectedIds.length })}
                </Text>
                {canEdit && selectedIds.length > 0 ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={gt("Remove all managed projects")}
                    onPress={handleRemoveAll}
                    className="-mx-2 -my-1 px-2 py-1 active:opacity-60"
                  >
                    <Text className="text-sm font-zerocode-medium text-danger-foreground">
                      <T>Remove all</T>
                    </Text>
                  </Pressable>
                ) : null}
              </View>
              {initialAttached.map((candidate, index) => {
                const candidateOpenInCwd = candidate.project?.workspaceRoot?.trim() || null;
                const candidateIsScratch =
                  candidate.project !== null &&
                  (candidate.project.isScratch === true ||
                    isScratchProject(candidate.project, scratchWorkspaceRoot));
                const showOverflowRow = !hasSearch && overflowAttachedCount > 0;
                return (
                  <ProjectCandidateRow
                    key={candidate.projectId}
                    environmentId={props.environmentId}
                    candidate={candidate}
                    disabled={!canEdit}
                    isFirst={index === 0}
                    isLast={index === initialAttached.length - 1 && !showOverflowRow}
                    onPress={() => handleToggle(candidate.projectId)}
                    openInHost={
                      canShowOpenIn && !candidateIsScratch && candidateOpenInCwd !== null
                        ? {
                            availableEditors,
                            fileManagerKind,
                            onSelectEditor: (editor) =>
                              void handleOpenInEditor(candidateOpenInCwd, editor, candidate.title),
                          }
                        : undefined
                    }
                  />
                );
              })}
              {showAllAttached && overflowAttached.length > 0 ? (
                <Animated.View
                  entering={SUPER_PROJECT_DISCLOSURE_ENTER}
                  exiting={SUPER_PROJECT_DISCLOSURE_EXIT}
                  layout={SUPER_PROJECT_DISCLOSURE_LAYOUT}
                >
                  {overflowAttached.map((candidate) => {
                    const candidateOpenInCwd = candidate.project?.workspaceRoot?.trim() || null;
                    const candidateIsScratch =
                      candidate.project !== null &&
                      (candidate.project.isScratch === true ||
                        isScratchProject(candidate.project, scratchWorkspaceRoot));
                    return (
                      <ProjectCandidateRow
                        key={candidate.projectId}
                        environmentId={props.environmentId}
                        candidate={candidate}
                        disabled={!canEdit}
                        isFirst={false}
                        isLast={false}
                        onPress={() => handleToggle(candidate.projectId)}
                        openInHost={
                          canShowOpenIn && !candidateIsScratch && candidateOpenInCwd !== null
                            ? {
                                availableEditors,
                                fileManagerKind,
                                onSelectEditor: (editor) =>
                                  void handleOpenInEditor(
                                    candidateOpenInCwd,
                                    editor,
                                    candidate.title,
                                  ),
                              }
                            : undefined
                        }
                      />
                    );
                  })}
                </Animated.View>
              ) : null}
              {!hasSearch && overflowAttachedCount > 0 ? (
                <Animated.View layout={SUPER_PROJECT_DISCLOSURE_LAYOUT}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={
                      showAllAttached
                        ? gt("Show less")
                        : gt("Show {count} more", { count: overflowAttachedCount })
                    }
                    onPress={() => setExpandedThreadKey(showAllAttached ? null : threadKey)}
                    className={cn(
                      "min-h-12 flex-row items-center justify-center gap-1.5 bg-grouped-card px-4 py-3 active:bg-subtle",
                      Platform.OS === "android" ? "rounded-b-[28px]" : "rounded-b-2xl",
                    )}
                  >
                    <ManagedProjectsOverflowChevron expanded={showAllAttached} />
                    <Text className="text-sm font-zerocode-medium text-foreground-muted">
                      {showAllAttached
                        ? gt("Show less")
                        : gt("Show {count} more", { count: overflowAttachedCount })}
                    </Text>
                  </Pressable>
                </Animated.View>
              ) : null}
            </Animated.View>
          ) : null}

          <Animated.View layout={SUPER_PROJECT_DISCLOSURE_LAYOUT}>
            <Text className="px-1 pb-2 text-sm font-zerocode-medium text-foreground-muted">
              <T>Available projects</T>
            </Text>
            {available.length > 0 ? (
              available.map((candidate, index) => (
                <ProjectCandidateRow
                  key={candidate.projectId}
                  environmentId={props.environmentId}
                  candidate={candidate}
                  disabled={!canEdit || atLimit}
                  isFirst={index === 0}
                  isLast={index === available.length - 1}
                  onPress={() => handleToggle(candidate.projectId)}
                />
              ))
            ) : (
              <View className="rounded-2xl bg-grouped-card px-4 py-4">
                <Text className="text-sm text-foreground-muted">
                  {hasSearch
                    ? attached.length === 0
                      ? gt("No matching projects")
                      : gt("No other matching projects")
                    : selectedIds.length > 0
                      ? gt("All other projects in this environment are attached.")
                      : gt("No other projects in this environment.")}
                </Text>
              </View>
            )}
          </Animated.View>
        </NativeScrollView>
      </ScreenContent>
      {toastState ? (
        <View
          key={toastState.id}
          collapsable={false}
          pointerEvents="box-none"
          className="absolute inset-x-4 z-50"
          style={{ bottom: bottomInset + searchToolbarInset + 12 }}
        >
          <Toast
            tone={toastState.tone}
            message={toastState.message}
            description={toastState.description}
            dismissMode="swipe"
            onDismiss={dismissToast}
          />
        </View>
      ) : null}
    </View>
  );
}

export function ThreadManagedProjectsSheet({
  route,
}: StaticScreenProps<ThreadManagedProjectsRouteParams>) {
  const navigation = useNavigation();
  return (
    <ThreadManagedProjectsView
      environmentId={route.params.environmentId}
      threadId={route.params.threadId}
      presentation="sheet"
      onClose={() => navigation.goBack()}
    />
  );
}
