/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import type { TTeamPerson, TTeamRequest, TTeamRoom } from "./types";

export const TEAM_REFRESH_EVENT = "team:refresh";
export const TEAM_SIDEBAR_LIMIT = 5;

export function teamIndexKey(workspaceSlug: string): string {
  return "/api/workspaces/" + workspaceSlug + "/team/index/";
}

export function teamFeedKey(workspaceSlug: string): string {
  return "/api/workspaces/" + workspaceSlug + "/team/feed/";
}

export function peopleHref(workspaceSlug: string, roomId?: string, messageId?: number): string {
  if (roomId && messageId != null) return `/${workspaceSlug}/people/${roomId}/?message=${messageId}`;
  if (roomId) return `/${workspaceSlug}/people/${roomId}/`;
  return `/${workspaceSlug}/people/`;
}

export function peopleUserHref(workspaceSlug: string, userId: string): string {
  return `/${workspaceSlug}/people/?user=${userId}`;
}

export function peopleProjectHref(workspaceSlug: string, projectId: string): string {
  return `/${workspaceSlug}/people/?project=${projectId}`;
}

export function requestAnswerHref(workspaceSlug: string, request: TTeamRequest): string {
  return peopleHref(workspaceSlug, request.room_id, request.message_id);
}

export function teamEventsUrl(
  workspaceSlug: string,
  liveBaseUrl: string,
  liveBasePath: string,
  origin: string
): string {
  const base = (liveBaseUrl || "").trim() || origin;
  const path = (liveBasePath || "/live").replace(/\/$/, "") || "/live";
  return `${base}${path}/team/${workspaceSlug}/events`;
}

export function isPeopleRoom(room: TTeamRoom): boolean {
  return room.kind === "direct";
}

export function isGroupRoom(room: TTeamRoom): boolean {
  return room.kind !== "direct";
}

export function sortRooms(rooms: TTeamRoom[]): TTeamRoom[] {
  return [...rooms].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    const aUnread = a.unread > 0 && !a.muted;
    const bUnread = b.unread > 0 && !b.muted;
    if (aUnread !== bUnread) return aUnread ? -1 : 1;
    return Date.parse(b.updated_at) - Date.parse(a.updated_at);
  });
}

export function sidebarRooms(rooms: TTeamRoom[], kind: "people" | "groups"): TTeamRoom[] {
  const filtered = rooms.filter(kind === "people" ? isPeopleRoom : isGroupRoom);
  return sortRooms(filtered).slice(0, TEAM_SIDEBAR_LIMIT);
}

export function roomLabel(room: TTeamRoom, people: TTeamPerson[], me: string): string {
  if (room.kind === "direct") {
    const otherId = room.members.find((id) => id !== me);
    const person = people.find((entry) => entry.id === otherId);
    if (person?.name) return person.name;
  }
  return room.name;
}

export function roomAvatar(room: TTeamRoom, people: TTeamPerson[], me: string): string | null {
  if (room.kind !== "direct") return null;
  const otherId = room.members.find((id) => id !== me);
  return people.find((entry) => entry.id === otherId)?.avatar ?? null;
}

export function outstandingRequests(requests: TTeamRequest[], me: string): TTeamRequest[] {
  return requests.filter((request) => request.recipient_id === me);
}

export function personName(people: TTeamPerson[], userId: string): string {
  return people.find((person) => person.id === userId)?.name ?? "Someone";
}

export function projectName(projects: { id: string; name: string }[], projectId: string): string {
  return projects.find((project) => project.id === projectId)?.name ?? "Project";
}

export function unreadTotal(rooms: TTeamRoom[]): number {
  return rooms.reduce((sum, room) => sum + (room.unread > 0 && !room.muted ? room.unread : 0), 0);
}
