import { Link } from "@tanstack/react-router";
import type { SshAgentClient } from "@zerocode/client-runtime/ssh";
import { AuthTerminalOperateScope, type ScopedThreadRef } from "@zerocode/contracts";
import type { SshAgentRequest } from "@zerocode/contracts/ssh";
import { T, useGT } from "gt-react";
import { TerminalIcon } from "lucide-react";
import { lazy, Suspense, useEffect, useState } from "react";
import { useEnvironment } from "../../state/environments";
import { useEnvironmentScope } from "../../state/session";
import { ComposerBanner } from "../chat/ComposerBanner";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { acceptsSshRequest } from "./sshApproval";
import { sshAgentFor, stopSshAttachment, useSshAttachment } from "./sshAttachment";
import { sshAddress } from "./sshWorkspace.logic";
import { reportSshError } from "./useSshWorkspace";

const SshReviewDialog = lazy(() => import("./SshReviewDialog"));

export function SshChatControls({ thread }: { thread: ScopedThreadRef }) {
  const environment = useEnvironment(thread.environmentId);
  const allowed = useEnvironmentScope(thread.environmentId, AuthTerminalOperateScope);
  if (
    !allowed ||
    !environment?.serverConfig?.sshWorkspace ||
    environment.connection.phase !== "connected"
  )
    return null;
  return <SshChatWatch key={`${thread.environmentId}:${thread.threadId}`} thread={thread} />;
}

function SshChatWatch({ thread }: { thread: ScopedThreadRef }) {
  const [agent] = useState(() => sshAgentFor(thread));
  const [requests, setRequests] = useState<readonly SshAgentRequest[]>([]);
  const linked = useSshAttachment();
  const shared =
    linked?.thread.threadId === thread.threadId &&
    linked.thread.environmentId === thread.environmentId
      ? linked
      : null;
  // oxlint-disable-next-line zerocode/no-unreasoned-state-sync -- approvals belong to the currently visible chat on its authenticated agent connection
  useEffect(() => agent.watch(thread.threadId, setRequests), [agent, thread.threadId]);
  const request = requests.find((item) => item.threadId === thread.threadId);
  if (!shared && !request) return null;
  return (
    <div className="mb-2">
      <ComposerBanner.Root detached variant={request ? "warning" : "info"}>
        {shared && (
          <ComposerBanner.Row layout="approval">
            <ComposerBanner.Icon>
              <TerminalIcon />
            </ComposerBanner.Icon>
            <ComposerBanner.Content>
              <span className="truncate">
                {shared.origin.label} → <bdi dir="ltr">{sshAddress(shared.session.host)}</bdi>
              </span>
            </ComposerBanner.Content>
            <ComposerBanner.Actions>
              <Button
                size="xs"
                variant="ghost"
                render={
                  <Link to="/ssh" search={{ via: shared.origin.id, session: shared.session.id }} />
                }
              >
                <T>Open terminal</T>
              </Button>
              <Button size="xs" variant="outline" onClick={() => stopSshAttachment(shared)}>
                <T>Stop AI control</T>
              </Button>
            </ComposerBanner.Actions>
          </ComposerBanner.Row>
        )}
        {request && (
          <SshRequestRow
            key={request.id}
            agent={agent}
            request={request}
            thread={thread}
            valid={!!shared && acceptsSshRequest(shared, request)}
          />
        )}
      </ComposerBanner.Root>
    </div>
  );
}

function SshRequestRow({
  agent,
  request,
  thread,
  valid,
}: {
  agent: SshAgentClient;
  request: SshAgentRequest;
  thread: ScopedThreadRef;
  valid: boolean;
}) {
  const gt = useGT();
  const [review, setReview] = useState(false);
  const profile = request.action === "profile" || request.action === "connect";
  const label = profile
    ? request.action === "profile"
      ? gt("Review a proposed SSH host")
      : gt("Review an SSH connection")
    : !valid
      ? gt("This session is no longer shared on this device.")
      : request.action === "read"
        ? gt("Review terminal output before sharing")
        : gt("Review an SSH action");
  const decline = () => void agent.decline(request).catch(reportSshError);
  return (
    <>
      <ComposerBanner.Row layout="approval">
        <ComposerBanner.Icon>
          <TerminalIcon />
        </ComposerBanner.Icon>
        <ComposerBanner.Content>{label}</ComposerBanner.Content>
        <ComposerBanner.Actions>
          <Button size="xs" variant="ghost" onClick={decline}>
            <T>Decline</T>
          </Button>
          {(profile || valid) && (
            <Button size="xs" onClick={() => setReview(true)}>
              <T>Review</T>
            </Button>
          )}
        </ComposerBanner.Actions>
      </ComposerBanner.Row>
      {review && (
        <Suspense fallback={<Spinner />}>
          <SshReviewDialog
            request={request}
            thread={thread}
            agent={agent}
            close={() => setReview(false)}
          />
        </Suspense>
      )}
    </>
  );
}
