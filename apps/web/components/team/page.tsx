/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { setToast } from "@plane/blocks/toast";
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

const profileViewport = "(min-width: 1024px)";
const watchViewport = (update: () => void) => {
  const query = window.matchMedia(profileViewport);
  query.addEventListener("change", update);
  return () => query.removeEventListener("change", update);
};
const hasProfileSpace = () => window.matchMedia(profileViewport).matches;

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
  const desktop = useSyncExternalStore(watchViewport, hasProfileSpace, () => false);
  const [selectedProfile, setProfileId] = useState<string | null | undefined>(undefined);
  const [actionsHost, setActionsHost] = useState<HTMLDivElement | null>(null);
  const settingsOpen = !roomId && !userParam && !projectParam && searchParams.get("settings") === "1";
  const [groupOpen, setGroupOpen] = useState(false);
  const [manageRoom, setManageRoom] = useState<TeamRoom | null>(null);
  const resolvingRef = useRef(false);
  const failedResolveRef = useRef<string | null>(null);
  const resolveKey = resolveAttemptKey(userParam, projectParam);

  const activeRoom = useMemo(() => index?.rooms.find((room) => room.id === roomId) ?? null, [index?.rooms, roomId]);

  const peer = activeRoom?.kind === "direct" ? activeRoom.members.find((id) => id !== index?.me) : undefined;
  const profileId = selectedProfile === undefined ? (desktop ? peer : null) : selectedProfile;
  const docked = Boolean(desktop && peer && peer === profileId && !settingsOpen);

  useEffect(() => {
    setProfileId(undefined);
  }, [roomId, workspaceSlug]);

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
      router.replace(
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
        router.replace(peoplePath(workspaceSlug));
        setToast({ type: "error", title: "Could not open conversation", message: errorDetail(resolveError) });
      }
    };
    void resolve();
  }, [highlightMessageId, index, projectParam, resolveKey, roomId, router, userParam, workspaceSlug]);

  const openPerson = async (userId: string) => {
    if (!index) return;
    setProfileId(undefined);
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

  const showSidePanel = Boolean(profileId || settingsOpen);

  return (
    <div className="flex h-full min-h-0 w-full overflow-hidden bg-surface-1">
      <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {!roomId && (userParam || projectParam) ? (
          <div className="grid h-full place-items-center text-secondary" role="status">
            Opening conversation…
          </div>
        ) : !roomId ? (
          <TeamSidebar
            key={searchParams.get("directory") ?? "all"}
            workspaceSlug={workspaceSlug}
            initialTab={searchParams.get("directory") === "agents" ? "Agents" : "All"}
            index={index}
            onSelectRoom={(room) => {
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
            onOpenSettings={() => router.push(peoplePath(workspaceSlug, undefined, { settings: "1" }))}
          />
        ) : (
          <TeamConversation
            key={roomId}
            workspaceSlug={workspaceSlug}
            index={index}
            roomId={roomId}
            highlightMessageId={highlightMessageId}
            onBack={() => router.push(peoplePath(workspaceSlug))}
            onOpenProfile={setProfileId}
            actionsHost={docked ? actionsHost : null}
            onManageGroup={() => {
              setManageRoom(activeRoom);
              setGroupOpen(true);
            }}
            onJumpToMessage={(messageId) =>
              router.push(peoplePath(workspaceSlug, roomId, { message: String(messageId) }))
            }
            onJumpToLatest={() => router.push(peoplePath(workspaceSlug, roomId))}
          />
        )}
      </main>

      {showSidePanel && (
        <div className="fixed inset-0 z-20 overflow-y-auto bg-surface-1 lg:static lg:z-auto lg:h-full lg:min-h-0 lg:w-80 lg:shrink-0 lg:border-l lg:border-subtle">
          {settingsOpen ? (
            <TeamSettingsPanel
              workspaceSlug={workspaceSlug}
              index={index}
              onClose={() => router.replace(peoplePath(workspaceSlug))}
            />
          ) : (
            profileId && (
              <TeamProfilePanel
                key={profileId}
                workspaceSlug={workspaceSlug}
                index={index}
                userId={profileId}
                currentPeer={peer === profileId}
                mountActions={docked ? setActionsHost : undefined}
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
