import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { squashAtomCommandFailure } from "@zerocode/client-runtime/state/runtime";
import {
  ensureBrowseDirectoryPath,
  getBrowseParentPath,
} from "@zerocode/client-runtime/state/projects";
import { type EnvironmentId, FilesystemBrowseError, type ProjectId } from "@zerocode/contracts";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useState } from "react";

import { appAtomRegistry } from "../../state/atom-registry";
import { filesystemEnvironment } from "../../state/filesystem";
import { useEnvironmentPresentation } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import { ChooseFolderScreen } from "../projects/AddProjectScreen";
import { chosenFoldersAtom } from "./data-transfer";

const HOME_FOLDER = "~/";
const isFilesystemBrowseError = Schema.is(FilesystemBrowseError);

/** Picks where a project of a reviewed import is on the environment's machine. */
export function SettingsDataImportFolderRouteScreen({
  route,
}: StaticScreenProps<{
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectTitle: string;
  readonly folder: string;
}>) {
  const { environmentId, projectId, projectTitle, folder } = route.params;
  const gt = useGT();
  const navigation = useNavigation();
  const { presentation } = useEnvironmentPresentation(environmentId);
  const browse = useAtomQueryRunner(filesystemEnvironment.browse, {
    reportFailure: false,
    reportDefect: false,
  });
  const [start, setStart] = useState(() => getBrowseParentPath(folder) ?? HOME_FOLDER);
  const { failure } = useEnvironmentQuery(
    filesystemEnvironment.browse({ environmentId, input: { partialPath: start } }),
  );
  // The folder can be one of another computer, so start at its closest parent that exists here,
  // or at home when even its drive is missing.
  if (isFilesystemBrowseError(failure) && start !== HOME_FOLDER) {
    setStart(getBrowseParentPath(start) ?? HOME_FOLDER);
  }

  return (
    <ChooseFolderScreen
      environmentId={environmentId}
      title={gt("Folder for {project}", { project: projectTitle })}
      description={gt("Choose where this project is on {environment}.", {
        environment: presentation?.entry.target.label ?? "",
      })}
      start={start}
      onChoose={async (path) => {
        const listed = await browse({
          environmentId,
          input: { partialPath: ensureBrowseDirectoryPath(path) },
        });
        const refusal = AsyncResult.isFailure(listed) ? squashAtomCommandFailure(listed) : null;
        const missing = isFilesystemBrowseError(refusal) && refusal.pathMissing === true;
        appAtomRegistry.update(chosenFoldersAtom(environmentId), (chosen) => ({
          ...chosen,
          [projectId]: { path, missing },
        }));
        navigation.goBack();
      }}
    />
  );
}
