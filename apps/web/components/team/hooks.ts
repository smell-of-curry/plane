/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useEffect } from "react";
import useSWR, { mutate } from "swr";
import { workKey } from "../team-nav/directory";
import { teamClient } from "./client";
import { TEAM_REFRESH_EVENT, shouldRetryTeamError, teamIndexKey, teamMessagesKey, teamProfileKey } from "./helpers";

const TEAM_SWR = {
  revalidateOnFocus: true,
  revalidateOnReconnect: true,
  shouldRetryOnError: shouldRetryTeamError,
};

export { useTeamIndex } from "../team-nav/use-team-index";

export const useTeamProfile = (workspaceSlug: string, userId: string | null) =>
  useSWR(
    workspaceSlug && userId ? teamProfileKey(workspaceSlug, userId) : null,
    () => teamClient.profile(workspaceSlug, userId as string),
    TEAM_SWR
  );

export const useTeamMessages = (
  workspaceSlug: string,
  roomId: string | null,
  params?: { before?: number; q?: string; around?: number }
) =>
  useSWR(
    workspaceSlug && roomId ? teamMessagesKey(workspaceSlug, roomId, params) : null,
    () => teamClient.messages(workspaceSlug, roomId as string, params),
    { ...TEAM_SWR, keepPreviousData: false }
  );

export const refreshTeamIndex = async (workspaceSlug: string) => {
  await Promise.all([
    mutate(teamIndexKey(workspaceSlug)),
    mutate((key) => Array.isArray(key) && key[0] === workKey(workspaceSlug)),
  ]);
};

export const refreshTeamRoom = (workspaceSlug: string, roomId: string) =>
  mutate((key) => typeof key === "string" && key.startsWith(`/api/workspaces/${workspaceSlug}/team/rooms/${roomId}/`));

export const refreshTeamProfile = (workspaceSlug: string, userId: string) =>
  mutate(teamProfileKey(workspaceSlug, userId));

export const useTeamRefresh = (workspaceSlug: string, roomId?: string | null, profileId?: string | null) => {
  useEffect(() => {
    if (!workspaceSlug) return;
    const onRefresh = () => {
      if (roomId) void refreshTeamRoom(workspaceSlug, roomId);
      if (profileId) void refreshTeamProfile(workspaceSlug, profileId);
    };
    if (roomId) window.addEventListener("team:chat", onRefresh);
    window.addEventListener(TEAM_REFRESH_EVENT, onRefresh);
    return () => {
      if (roomId) window.removeEventListener("team:chat", onRefresh);
      window.removeEventListener(TEAM_REFRESH_EVENT, onRefresh);
    };
  }, [workspaceSlug, roomId, profileId]);
};

export function refreshAfterWrite(slug: string, roomId: string, kind: "chat" | "read") {
  const event = new CustomEvent("team:local", { cancelable: true, detail: { slug, kind } });
  if (window.dispatchEvent(event)) {
    // TeamLive is only mounted inside the workspace shell.
    if (kind === "chat") void refreshTeamRoom(slug, roomId);
    void refreshTeamIndex(slug);
  }
}
