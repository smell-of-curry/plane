/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useEffect, useRef, useState } from "react";
import { Collapsible } from "@makeplane/propel/components/collapsible";
import { setToast } from "@plane/blocks/toast";
import { teamClient } from "./client";
import { TeamConversation } from "./conversation";
import { errorDetail, findIssueRoom, isForbiddenError } from "./helpers";
import { refreshTeamIndex, useTeamIndex } from "./hooks";

type TeamDiscussionProps = {
  issueId: string;
  projectId: string;
  workspaceSlug: string;
};

export function TeamDiscussion(props: TeamDiscussionProps) {
  return <IssueDiscussion key={props.issueId} {...props} />;
}

function IssueDiscussion(props: TeamDiscussionProps) {
  const { issueId, projectId, workspaceSlug } = props;
  const { data: index, error, isLoading } = useTeamIndex(workspaceSlug);
  const [open, setOpen] = useState(false);
  const [roomId, setRoomId] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const failedRef = useRef(false);

  useEffect(() => {
    if (!open || !index || roomId || opening || failedRef.current) return;
    const existing = findIssueRoom(index.rooms, issueId);
    if (existing) {
      setRoomId(existing.id);
      return;
    }
    setOpening(true);
    void teamClient
      .createRoom(workspaceSlug, { kind: "issue", project_id: projectId, issue_id: issueId })
      .then(async (room) => {
        setRoomId(room.id);
        await refreshTeamIndex(workspaceSlug);
      })
      .catch((createError) => {
        failedRef.current = true;
        setOpen(false);
        setToast({ type: "error", title: "Could not open discussion", message: errorDetail(createError) });
      })
      .finally(() => setOpening(false));
  }, [index, issueId, open, opening, projectId, roomId, workspaceSlug]);

  if (error && isForbiddenError(error)) return null;

  return (
    <section className="rounded-md border border-subtle bg-surface-1">
      <Collapsible
        open={open}
        onOpenChange={(next) => {
          if (next) failedRef.current = false;
          setOpen(next);
        }}
        trigger={<span className="text-body-sm-medium text-primary">Discussion</span>}
      >
        <div className="h-[28rem] min-h-0 border-t border-subtle">
          {error && (
            <p className="p-4 text-secondary" role="alert">
              {isForbiddenError(error)
                ? "Team chat is available to workspace members."
                : errorDetail(error, "Could not load discussion.")}
            </p>
          )}
          {(isLoading || opening || (open && !roomId && !error)) && (
            <p className="p-4 text-secondary">Loading discussion…</p>
          )}
          {index && roomId && !error && (
            <TeamConversation
              key={`${issueId}-${roomId}`}
              workspaceSlug={workspaceSlug}
              index={index}
              roomId={roomId}
              compact
            />
          )}
        </div>
      </Collapsible>
    </section>
  );
}
