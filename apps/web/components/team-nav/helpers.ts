/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import type { SectionKey, TTeamIndex, TTeamPerson, TTeamRequest, TTeamRoom } from "./types";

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

export const defaultSections: SectionKey[] = ["navigation", "favorites", "projects", "groups", "people"];

export type SidebarRow = {
  id: string;
  label: string;
  avatar?: string | null;
  room?: TTeamRoom;
  pinned: boolean;
};

export function orderedRows(rows: SidebarRow[], order: string[], limit = TEAM_SIDEBAR_LIMIT): SidebarRow[] {
  const rank = new Map(order.map((id, index) => [id, index]));
  // Preserve activity order until a member explicitly arranges their list.
  const sorted = [...rows].sort(
    (a, b) => Number(b.pinned) - Number(a.pinned) || (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity)
  );
  return sorted.filter(
    (entry, i) => i < limit || entry.pinned || (entry.room && entry.room.unread > 0 && !entry.room.muted)
  );
}

export function sidebarRows(index: TTeamIndex, kind: "people" | "groups"): SidebarRow[] {
  const { rooms, people, me, sidebar } = index;
  const rows: SidebarRow[] = [];
  const seen = new Set<string>([me]);
  for (const room of sortRooms(rooms)) {
    if (kind === "people" ? !isPeopleRoom(room) : !isGroupRoom(room)) continue;
    // Merely visiting a project or opening an empty discussion must not crowd out real groups.
    if (room.kind !== "group" && room.has_messages === false && !room.pinned && !room.unread && room.kind !== "direct")
      continue;
    const id = room.kind === "direct" ? room.members.find((user) => user !== me) : room.id;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    rows.push({
      id,
      label: roomLabel(room, people, me),
      avatar: roomAvatar(room, people, me),
      room,
      pinned: room.pinned,
    });
  }
  if (kind === "people") {
    const pins = new Set(sidebar?.pins);
    const contacts = people
      .filter((person) => !seen.has(person.id))
      .sort(
        (a, b) =>
          Number(b.automated && b.permissions.split(",").includes("work")) -
          Number(a.automated && a.permissions.split(",").includes("work"))
      );
    for (const person of contacts) {
      rows.push({
        id: person.id,
        label: person.name,
        avatar: person.avatar,
        pinned: pins.has(person.id),
      });
    }
  }
  return orderedRows(rows, sidebar?.[kind] ?? []);
}

export function moveRow<T>(items: T[], from: number, to: number): T[] {
  if (to < 0 || to >= items.length || from < 0 || from >= items.length || from === to) return items;
  const result = [...items];
  result.splice(to, 0, ...result.splice(from, 1));
  return result;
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
