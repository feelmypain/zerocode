import { workspaceAreaProps } from "../lib/workspaceFocus";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import { scopeProjectRef } from "@zerocode/client-runtime/environment";
import { createFileRoute, useRouter } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { isElectron } from "../env";
import { NoProjectsHero } from "../components/NoProjectsHero";
import { sortScopedProjectsForSidebar } from "../components/Sidebar.logic";
import { Button } from "../components/ui/button";
import { HostedEmptyState } from "../components/HostedEmptyState";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../components/ui/empty";
import { SidebarInset } from "../components/ui/sidebar";
import { WorkspacePageHeader } from "../components/WorkspacePageHeader";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { useScratchProject } from "../hooks/useScratchProject";
import {
  readProject,
  useAllEnvironmentShellsBootstrapped,
  useProjects,
  useVisibleThreadShells,
} from "../state/entities";
import { useEnvironments, usePrimaryEnvironmentId } from "../state/environments";

function ChatIndexRouteView() {
  const { authGateState } = Route.useRouteContext();
  const { environments, isReady } = useEnvironments();

  if (authGateState.status === "hosted-static") {
    if (!isReady) return null;
    if (environments.length === 0) return <HostedEmptyState />;
  }

  return <IndexDraftLanding />;
}

function IndexDraftLanding() {
  const projects = useProjects();
  const threads = useVisibleThreadShells();
  const bootstrapped = useAllEnvironmentShellsBootstrapped();
  const { environments, isReady: environmentsReady } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { scratchEnvironmentId, openScratchProject } = useScratchProject();
  const handleNewThread = useNewThreadHandler();
  const router = useRouter();
  // Read at effect time; this page can stay mounted while the router is already navigating away.
  const isStillOnIndex = useEffectEvent(() => router.state.location.pathname === "/");
  const openScratch = useEffectEvent(openScratchProject);
  const openThread = useEffectEvent(handleNewThread);
  const startedAttemptRef = useRef<number | null>(null);
  const [startState, setStartState] = useState({ failed: false, retryRequest: 0 });

  const scratchTargetEnvironmentId = scratchEnvironmentId(primaryEnvironmentId);
  const awaitingScratchAvailability =
    scratchTargetEnvironmentId === null &&
    (!environmentsReady ||
      environments.some(
        (environment) =>
          environment.connection.phase === "connecting" ||
          (environment.connection.phase === "connected" && environment.serverConfig === null),
      ));
  const mostRecentProject =
    sortScopedProjectsForSidebar(
      projects.filter((project) => project.archivedAt == null),
      threads,
      "updated_at",
    )[0] ?? null;
  const attempt = startState.retryRequest;

  // oxlint-disable-next-line zerocode/no-unreasoned-state-sync -- opens a No project draft when scratch is available (otherwise falls back to the most recent project) while still on the index
  useEffect(() => {
    // Starting a draft after the user has left would replace the page they picked.
    if (awaitingScratchAvailability || startedAttemptRef.current === attempt || !isStillOnIndex()) {
      return;
    }
    if (scratchTargetEnvironmentId !== null) {
      startedAttemptRef.current = attempt;
      void openScratch(scratchTargetEnvironmentId)
        .then((project) => {
          if (!isStillOnIndex()) return;
          if (project === null) {
            setStartState((state) => ({ ...state, failed: true }));
            return;
          }
          return openThread(scopeProjectRef(project.environmentId, project.id), {
            replace: true,
          }).then((opened) => {
            if (opened === null && isStillOnIndex()) {
              setStartState((state) => ({ ...state, retryRequest: state.retryRequest + 1 }));
            }
          });
        })
        .catch(() => {
          if (isStillOnIndex()) {
            setStartState((state) => ({ ...state, failed: true }));
          }
        });
      return;
    }
    if (mostRecentProject === null) {
      return;
    }
    const projectRef = scopeProjectRef(mostRecentProject.environmentId, mostRecentProject.id);
    if (readProject(projectRef) === null) {
      return;
    }
    startedAttemptRef.current = attempt;
    void openThread(projectRef, { replace: true })
      .then((opened) => {
        if (opened === null && isStillOnIndex()) {
          setStartState((state) => ({ ...state, retryRequest: state.retryRequest + 1 }));
        }
      })
      .catch(() => {
        if (isStillOnIndex()) {
          setStartState((state) => ({ ...state, failed: true }));
        }
      });
  }, [attempt, awaitingScratchAvailability, mostRecentProject, scratchTargetEnvironmentId]);

  if (scratchTargetEnvironmentId !== null || mostRecentProject !== null) {
    return startState.failed ? (
      <DraftStartError
        onRetry={() => {
          setStartState((state) => ({
            failed: false,
            retryRequest: state.retryRequest + 1,
          }));
        }}
      />
    ) : null;
  }
  // A pending environment cannot prove the workspace is empty.
  return bootstrapped && !awaitingScratchAvailability ? <NoProjectsHero /> : null;
}

function DraftStartError({ onRetry }: { readonly onRetry: () => void }) {
  const gt = useGT();
  const contentArea = workspaceAreaProps("home", 1, gt("Home", { $context: "the home screen" }));
  return (
    <SidebarInset
      {...contentArea}
      role="main"
      className="h-(--app-content-height) min-h-0 overflow-hidden overscroll-y-none"
    >
      {isElectron ? <WorkspacePageHeader electron /> : null}
      <Empty className="flex-1">
        <EmptyHeader className="max-w-md">
          <EmptyTitle>
            <T>Couldn’t start a new thread</T>
          </EmptyTitle>
          <EmptyDescription>
            <T>The project is still available. Try opening the draft again.</T>
          </EmptyDescription>
          <div className="mt-5 flex justify-center">
            <Button size="sm" onClick={onRetry}>
              <RefreshIcon size="md" />
              <T>Try again</T>
            </Button>
          </div>
        </EmptyHeader>
      </Empty>
    </SidebarInset>
  );
}

export const Route = createFileRoute("/_chat/")({
  component: ChatIndexRouteView,
});
