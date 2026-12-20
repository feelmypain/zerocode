import { useGT, useMessages } from "gt-react-native";

import { AppBar } from "../../components/ui/AppBar";
import type { AppBarAction, AppBarMenu } from "../../components/ui/AppBar.types";
import {
  useAdaptiveWorkspaceLayout,
  useWorkspacePaneState,
} from "../layout/AdaptiveWorkspaceLayout";
import type { ThreadInspectorMode } from "./thread-inspector-navigation";
import { managedProjectCountMessage } from "./threadProjectDisplay";
import { useWorkspaceBackNavigation } from "../layout/workspace/useAndroidWorkspaceNavigation";
import {
  threadTerminalMenu,
  useThreadGitMenuDefinition,
  type ThreadGitControlsProps,
} from "./ThreadGitControls";

export function ThreadHeader(props: {
  readonly title: string;
  readonly subtitle: string;
  readonly ephemeral?: boolean;
  readonly managedProjectCount?: number;
  readonly primaryIsScratch?: boolean;
  readonly onPressManagedProjects?: () => void;
  readonly gitControls: ThreadGitControlsProps;
  readonly onReturnToThread?: () => void;
  readonly draft?: boolean;
  readonly hasThreadCwd: boolean;
  readonly inspectorMode: ThreadInspectorMode | null;
  readonly onOpenFilesInspector: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const goBack = useWorkspaceBackNavigation();
  const { toggleAuxiliaryPane, startNewTask } = useAdaptiveWorkspaceLayout();
  const { panes } = useWorkspacePaneState();
  const isEphemeral = props.ephemeral === true;
  const gitMenu = useThreadGitMenuDefinition(
    isEphemeral ? { ...props.gitControls, hideGitMenu: true } : props.gitControls,
  );
  const terminalMenu = threadTerminalMenu(
    isEphemeral ? { ...props.gitControls, hideProjectScripts: true } : props.gitControls,
    m,
  );
  const filesVisible = props.inspectorMode === "files" && panes.auxiliaryPaneVisible;
  const managedProjectsBadgeLabel =
    !isEphemeral && props.managedProjectCount !== undefined && props.managedProjectCount > 0
      ? m(managedProjectCountMessage(props.managedProjectCount, props.primaryIsScratch))
      : null;
  const tappableManagedProjectsBadge =
    managedProjectsBadgeLabel !== null && props.onPressManagedProjects !== undefined
      ? {
          label: managedProjectsBadgeLabel,
          accessibilityLabel: gt("Manage projects, {badge}", {
            badge: managedProjectsBadgeLabel,
          }),
          onPress: props.onPressManagedProjects,
        }
      : null;
  const subtitle = [
    isEphemeral ? gt("Ephemeral") : null,
    props.subtitle || null,
    tappableManagedProjectsBadge === null ? managedProjectsBadgeLabel : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const actions: AppBarAction[] =
    !isEphemeral && props.hasThreadCwd
      ? [
          {
            accessibilityLabel: filesVisible ? gt("Close files") : gt("Open files"),
            icon: "folder",
            selected: filesVisible,
            disabled: !props.gitControls.canOpenFiles,
            separateBackground: false,
            onPress: filesVisible ? toggleAuxiliaryPane : props.onOpenFilesInspector,
          },
        ]
      : [];
  const menus = [gitMenu, terminalMenu].filter((menu): menu is AppBarMenu => menu !== null);

  return (
    <AppBar
      title={props.title}
      subtitle={subtitle}
      subtitleBadge={tappableManagedProjectsBadge}
      onBackToList={goBack}
      onCompose={props.draft ? undefined : startNewTask}
      backInSplitView={
        props.onReturnToThread
          ? {
              accessibilityLabel: gt("Return to chat"),
              icon: "chevron.left",
              onPress: props.onReturnToThread,
            }
          : undefined
      }
      actions={actions}
      menus={menus}
      hideBottomBorder
    />
  );
}
