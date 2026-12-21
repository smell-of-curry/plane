/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { EmptyStateDetailed } from "@plane/blocks/empty-state";
import { setToast } from "@plane/blocks/toast";
import { cn } from "@plane/utils";
import { teamClient } from "./client";
import { TeamConversation } from "./conversation";
import { TeamGroupDialog } from "./dialogs";
import {
  errorDetail,
  findDirectRoom,
  findProjectRoom,
  isForbiddenError,
  parseMessageId,
  peoplePath,
  resolveAttemptKey,
  shouldResolveDeepLink,
} from "./helpers";
import { refreshTeamIndex, useTeamIndex } from "./hooks";
import { TeamProfilePanel, TeamSettingsPanel } from "./profile";
import { TeamSidebar } from "./sidebar";
import type { TeamRoom } from "./types";

type TeamPageProps = {
  workspaceSlug: string;
  roomId?: string;
};

export function TeamPage(props: TeamPageProps) {
  const { workspaceSlug, roomId } = props;
  const router = useRouter();
  const searchParams = useSearchParams();
  const userParam = searchParams.get("user") ?? undefined;
  const projectParam = searchParams.get("project") ?? undefined;
  const highlightMessageId = parseMessageId(searchParams.get("message"));
  const { data: index, error, isLoading } = useTeamIndex(workspaceSlug);
  const [profileId, setProfileId] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [groupOpen, setGroupOpen] = useState(false);
  const [manageRoom, setManageRoom] = useState<TeamRoom | null>(null);
  const resolvingRef = useRef(false);
  const failedResolveRef = useRef<string | null>(null);
  const resolveKey = resolveAttemptKey(userParam, projectParam);

  const activeRoom = useMemo(() => index?.rooms.find((room) => room.id === roomId) ?? null, [index?.rooms, roomId]);

  useEffect(() => {
    setSettingsOpen(false);
    setProfileId((current) => {
      if (!current) return current;
      if (!roomId || !activeRoom) return current;
      if (activeRoom.kind === "direct" && activeRoom.members.includes(current)) return current;
      return null;
    });
  }, [activeRoom, roomId]);

  useEffect(() => {
    if (roomId || (!userParam && !projectParam)) {
      resolvingRef.current = false;
      failedResolveRef.current = null;
    }
  }, [projectParam, roomId, userParam]);

  useEffect(() => {
    if (!index || resolvingRef.current) return;
    if (!shouldResolveDeepLink(roomId, userParam, projectParam, failedResolveRef.current)) return;
    resolvingRef.current = true;
    const openRoom = (room: TeamRoom) => {
      router.push(
        peoplePath(workspaceSlug, room.id, highlightMessageId ? { message: String(highlightMessageId) } : undefined)
      );
    };
    const resolve = async () => {
      try {
        if (userParam) {
          const existing = findDirectRoom(index.rooms, index.me, userParam);
          const room =
            existing ?? (await teamClient.createRoom(workspaceSlug, { kind: "direct", members: [userParam] }));
          await refreshTeamIndex(workspaceSlug);
          openRoom(room);
          return;
        }
        if (projectParam) {
          const existing = findProjectRoom(index.rooms, projectParam);
          const room =
            existing ?? (await teamClient.createRoom(workspaceSlug, { kind: "project", project_id: projectParam }));
          await refreshTeamIndex(workspaceSlug);
          openRoom(room);
        }
      } catch (resolveError) {
        failedResolveRef.current = resolveKey;
        resolvingRef.current = false;
        setToast({ type: "error", title: "Could not open conversation", message: errorDetail(resolveError) });
      }
    };
    void resolve();
  }, [highlightMessageId, index, projectParam, resolveKey, roomId, router, userParam, workspaceSlug]);

  const openPerson = async (userId: string) => {
    if (!index) return;
    setSettingsOpen(false);
    setProfileId(null);
    try {
      const existing = findDirectRoom(index.rooms, index.me, userId);
      const room = existing ?? (await teamClient.createRoom(workspaceSlug, { kind: "direct", members: [userId] }));
      await refreshTeamIndex(workspaceSlug);
      router.push(peoplePath(workspaceSlug, room.id));
    } catch (openError) {
      setToast({ type: "error", title: "Could not open conversation", message: errorDetail(openError) });
    }
  };

  const openProject = async (projectId: string) => {
    if (!index) return;
    try {
      const existing = findProjectRoom(index.rooms, projectId);
      const room = existing ?? (await teamClient.createRoom(workspaceSlug, { kind: "project", project_id: projectId }));
      await refreshTeamIndex(workspaceSlug);
      router.push(peoplePath(workspaceSlug, room.id));
    } catch (openError) {
      setToast({ type: "error", title: "Could not open project conversation", message: errorDetail(openError) });
    }
  };

  if (error) {
    const forbidden = isForbiddenError(error);
    return (
      <div className="flex h-full items-center justify-center p-6 text-secondary" role="alert">
        {forbidden ? "Team chat is available to workspace members." : errorDetail(error, "Could not load people.")}
      </div>
    );
  }

  if (isLoading || !index) {
    return <div className="flex h-full items-center justify-center text-secondary">Loading people…</div>;
  }

  const showConversation = Boolean(roomId);
  const showSidePanel = Boolean(profileId || settingsOpen);

  return (
    <div className="flex h-full min-h-0 w-full overflow-hidden bg-surface-1">
      <div className={cn("h-full min-h-0 w-full md:w-80 md:shrink-0", showConversation && "hidden md:flex")}>
        <TeamSidebar
          index={index}
          activeRoomId={roomId}
          onSelectRoom={(room) => {
            setProfileId(null);
            setSettingsOpen(false);
            router.push(peoplePath(workspaceSlug, room.id));
          }}
          onSelectPerson={(userId) => void openPerson(userId)}
          onSelectProject={(projectId) => void openProject(projectId)}
          onOpenRequest={(requestRoomId, messageId) =>
            router.push(peoplePath(workspaceSlug, requestRoomId, { message: String(messageId) }))
          }
          onNewGroup={() => {
            setManageRoom(null);
            setGroupOpen(true);
          }}
          onOpenSettings={() => {
            setProfileId(null);
            setSettingsOpen(true);
          }}
        />
      </div>

      <main
        className={cn("flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden", !showConversation && "hidden md:flex")}
      >
        {roomId ? (
          <TeamConversation
            key={roomId}
            workspaceSlug={workspaceSlug}
            index={index}
            roomId={roomId}
            highlightMessageId={highlightMessageId}
            onBack={() => router.push(peoplePath(workspaceSlug))}
            onOpenProfile={setProfileId}
            onManageGroup={() => {
              setManageRoom(activeRoom);
              setGroupOpen(true);
            }}
            onJumpToMessage={(messageId) =>
              router.push(peoplePath(workspaceSlug, roomId, { message: String(messageId) }))
            }
            onJumpToLatest={() => router.push(peoplePath(workspaceSlug, roomId))}
          />
        ) : (
          <div className="flex h-full items-center justify-center p-6">
            <EmptyStateDetailed
              align="center"
              assetKey="inbox"
              title="Pick a conversation"
              description="Message a teammate, open a project room, or start a group."
            />
          </div>
        )}
      </main>

      {showSidePanel && (
        <div className="fixed inset-0 z-20 overflow-y-auto bg-surface-1 lg:static lg:z-auto lg:h-full lg:min-h-0 lg:w-80 lg:shrink-0 lg:border-l lg:border-subtle">
          {settingsOpen ? (
            <TeamSettingsPanel workspaceSlug={workspaceSlug} index={index} onClose={() => setSettingsOpen(false)} />
          ) : (
            profileId && (
              <TeamProfilePanel
                key={profileId}
                workspaceSlug={workspaceSlug}
                index={index}
                userId={profileId}
                onMessage={(userId) => void openPerson(userId)}
                onClose={() => setProfileId(null)}
              />
            )
          )}
        </div>
      )}

      <TeamGroupDialog
        open={groupOpen}
        workspaceSlug={workspaceSlug}
        index={index}
        room={manageRoom}
        onClose={() => setGroupOpen(false)}
        onSaved={(room) => {
          void refreshTeamIndex(workspaceSlug);
          router.push(peoplePath(workspaceSlug, room.id));
        }}
      />
    </div>
  );
}
