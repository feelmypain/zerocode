import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { scopeThreadRef } from "@zerocode/client-runtime/environment";
import { errorDisplayMessage } from "@zerocode/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@zerocode/client-runtime/state/runtime";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@zerocode/client-runtime/state/shell";
import {
  AuthOrchestrationOperateScope,
  normalizeManagedProjectIds,
  THREAD_MANAGED_PROJECTS_MAX,
  type EnvironmentId,
  type OrchestrationProjectShell,
  type ProjectId,
  type ThreadId,
} from "@zerocode/contracts";
import { foldSearchQuery } from "@zerocode/shared/paletteSearch";
import * as Haptics from "expo-haptics";
import { msg, T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Platform, Pressable, View } from "react-native";

import { ProjectFavicon } from "../../components/ProjectFavicon";
import { AppBar } from "../../components/ui/AppBar";
import type { AppBarSearch } from "../../components/ui/AppBar.types";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SelectionRow } from "../../components/ui/SelectionRow";
import { READABLE_WIDTH_STYLE } from "../../components/ui/listMetrics";
import { useSearchToolbarInset, useUnadjustedBottomInset } from "../../components/ui/useBarInset";
import { m, type MessageResolver } from "../../i18n/messages";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useProjects, useThreadShell } from "../../state/entities";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";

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

export function canThreadManageProjects(
  thread: Pick<EnvironmentThreadShell, "lineage" | "ephemeral">,
): boolean {
  return thread.lineage.relationshipToParent !== "subagent" && thread.ephemeral !== true;
}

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

function ProjectCandidateRow(props: {
  readonly environmentId: EnvironmentId;
  readonly candidate: ManagedProjectCandidate;
  readonly disabled: boolean;
  readonly isFirst: boolean;
  readonly isLast: boolean;
  readonly onPress: () => void;
}) {
  const resolve = useMessages();
  const { candidate } = props;
  return (
    <SelectionRow
      role="checkbox"
      title={candidate.title}
      subtitle={candidateSubtitle(candidate, resolve)}
      selected={candidate.selected}
      disabled={props.disabled}
      isFirst={props.isFirst}
      isLast={props.isLast}
      leading={
        candidate.project ? (
          <ProjectFavicon
            environmentId={props.environmentId}
            projectTitle={candidate.project.title}
            workspaceRoot={candidate.project.workspaceRoot}
            faviconPath={candidate.project.faviconPath}
            projectIcon={candidate.project.projectIcon}
            size={22}
          />
        ) : (
          <SymbolView
            name="folder"
            size={18}
            tintColorClassName="accent-icon-muted"
            type="monochrome"
          />
        )
      }
      onPress={props.onPress}
    />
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
  const thread = useThreadShell(scopeThreadRef(props.environmentId, props.threadId));
  const allProjects = useProjects();
  const environmentProjects = allProjects.filter(
    (project) => project.environmentId === props.environmentId,
  );
  const canOperate = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const setManagedProjects = useAtomCommand(threadEnvironment.setManagedProjects, {
    reportFailure: false,
  });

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
  const { attached, available, selectedIds, atLimit } = buildManagedProjectCandidates({
    primaryProjectId: thread.projectId,
    managedProjectIds: thread.managedProjectIds,
    projects: environmentProjects,
    query,
  });
  const hasSearch = query.trim().length > 0;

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
            {primaryProject ? (
              <Text className="text-xs text-foreground-tertiary">
                {gt("Primary project: {title}", { title: primaryProject.title })}
              </Text>
            ) : null}
            {notice ? (
              <Text className="pt-1 text-xs font-zerocode-medium text-warning-foreground">
                {notice}
              </Text>
            ) : null}
          </View>

          {attached.length > 0 ? (
            <View className="mb-5">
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
              {attached.map((candidate, index) => (
                <ProjectCandidateRow
                  key={candidate.projectId}
                  environmentId={props.environmentId}
                  candidate={candidate}
                  disabled={!canEdit}
                  isFirst={index === 0}
                  isLast={index === attached.length - 1}
                  onPress={() => handleToggle(candidate.projectId)}
                />
              ))}
            </View>
          ) : null}

          <View>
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
          </View>
        </NativeScrollView>
      </ScreenContent>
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
