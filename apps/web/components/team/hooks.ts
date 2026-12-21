/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useEffect } from "react";
import useSWR, { mutate } from "swr";
import { teamClient } from "./client";
import { TEAM_REFRESH_EVENT, shouldRetryTeamError, teamIndexKey, teamMessagesKey, teamProfileKey } from "./helpers";

const TEAM_SWR = {
  revalidateOnFocus: true,
  revalidateOnReconnect: true,
  shouldRetryOnError: shouldRetryTeamError,
};

export const useTeamIndex = (workspaceSlug: string) => {
  const swr = useSWR(
    workspaceSlug ? teamIndexKey(workspaceSlug) : null,
    () => teamClient.index(workspaceSlug),
    TEAM_SWR
  );

  const refreshIndex = swr.mutate;
  useEffect(() => {
    if (!workspaceSlug) return;
    const refresh = () => {
      void refreshIndex();
    };
    window.addEventListener(TEAM_REFRESH_EVENT, refresh);
    return () => window.removeEventListener(TEAM_REFRESH_EVENT, refresh);
  }, [workspaceSlug, refreshIndex]);

  return swr;
};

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

export const refreshTeamIndex = (workspaceSlug: string) => mutate(teamIndexKey(workspaceSlug));

export const refreshTeamRoom = (workspaceSlug: string, roomId: string) =>
  mutate((key) => typeof key === "string" && key.startsWith(`/api/workspaces/${workspaceSlug}/team/rooms/${roomId}/`));

export const refreshTeamProfile = (workspaceSlug: string, userId: string) =>
  mutate(teamProfileKey(workspaceSlug, userId));

export const useTeamRefresh = (workspaceSlug: string, roomId?: string | null, profileId?: string | null) => {
  useEffect(() => {
    if (!workspaceSlug) return;
    const onRefresh = () => {
      void refreshTeamIndex(workspaceSlug);
      if (roomId) void refreshTeamRoom(workspaceSlug, roomId);
      if (profileId) void refreshTeamProfile(workspaceSlug, profileId);
    };
    window.addEventListener(TEAM_REFRESH_EVENT, onRefresh);
    return () => window.removeEventListener(TEAM_REFRESH_EVENT, onRefresh);
  }, [workspaceSlug, roomId, profileId]);
};
