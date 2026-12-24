/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import type {
  SectionKey,
  SidebarOrder,
  TTeamAlert,
  TTeamPreferences,
  TTeamIndex,
  TTeamPerson,
  TTeamRequest,
  TTeamRoom,
} from "./types";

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
  const sorted = [...rooms];
  sorted.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    const aUnread = a.unread > 0 && !a.muted;
    const bUnread = b.unread > 0 && !b.muted;
    if (aUnread !== bUnread) return aUnread ? -1 : 1;
    return Date.parse(b.updated_at) - Date.parse(a.updated_at);
  });
  return sorted;
}

export const defaultSections: SectionKey[] = ["navigation", "favorites", "projects", "groups", "people"];

// The API expects every section exactly once, even when a deployment hides a section.
export function visibleSections(keys: SectionKey[], compact: boolean): SectionKey[] {
  return compact ? keys.filter((key) => key !== "groups") : keys;
}

export function mergeSectionOrder(previous: SectionKey[], ordered: SectionKey[]): SectionKey[] {
  const visible = new Set(ordered);
  let next = 0;
  return previous.map((key) => (visible.has(key) ? ordered[next++] : key));
}

export type SidebarRow = {
  id: string;
  label: string;
  avatar?: string | null;
  room?: TTeamRoom;
  pinned: boolean;
};

/** Viewer-only hidden room ids (sidebar display only; notifications unchanged). */
export function hiddenSidebarRooms(sidebar?: SidebarOrder): Set<string> {
  const hidden = sidebar?.hidden;
  if (!Array.isArray(hidden)) return new Set();
  return new Set(hidden.filter((id): id is string => typeof id === "string"));
}

export function directoryRooms<T extends Pick<TTeamRoom, "id" | "kind">>(
  rooms: T[],
  hidden: ReadonlySet<string>,
  tab: "All" | "Groups" | "Agents" | "Hidden",
  compact: boolean
): T[] {
  if (tab === "Agents") return [];
  return rooms.filter((room) => {
    if (tab === "Hidden") return hidden.has(room.id);
    if (compact && hidden.has(room.id)) return false;
    return tab !== "Groups" || room.kind !== "direct";
  });
}

export function orderedRows(rows: SidebarRow[], order: string[], limit = TEAM_SIDEBAR_LIMIT): SidebarRow[] {
  const rank = new Map(order.map((id, index) => [id, index]));
  // Preserve activity order until a member explicitly arranges their list.
  const sorted = [...rows];
  sorted.sort(
    (a, b) => Number(b.pinned) - Number(a.pinned) || (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity)
  );
  return sorted.filter(
    (entry, i) => i < limit || entry.pinned || (entry.room && entry.room.unread > 0 && !entry.room.muted)
  );
}

export function sidebarRows(index: TTeamIndex, kind: "people" | "groups", includePinnedGroups = false): SidebarRow[] {
  const { rooms, people, me, sidebar } = index;
  const hidden = hiddenSidebarRooms(sidebar);
  const rows: SidebarRow[] = [];
  const seen = new Set<string>([me]);
  for (const room of sortRooms(rooms)) {
    if (kind === "people" ? !isPeopleRoom(room) : !isGroupRoom(room)) continue;
    // Merely visiting a project or opening an empty discussion must not crowd out real groups.
    if (room.kind !== "group" && room.has_messages === false && !room.pinned && !room.unread && room.kind !== "direct")
      continue;
    const id = room.kind === "direct" ? room.members.find((user) => user !== me) : room.id;
    if (!id || seen.has(id) || hidden.has(room.id)) continue;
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
    const contacts = people.filter((person) => !seen.has(person.id));
    contacts.sort(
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
  const entries = orderedRows(rows, sidebar?.[kind] ?? []);
  if (kind !== "people" || !includePinnedGroups) return entries;
  // In the combined sidebar, only a deliberate pin earns a spot, even when another chat is unread.
  return [...sidebarRows(index, "groups"), ...entries].filter((row) => row.pinned);
}

export function sidebarRowIsGroup(item: SidebarRow): boolean {
  return !!item.room && isGroupRoom(item.room);
}

export function sidebarReorder(
  items: SidebarRow[],
  sidebar: SidebarOrder | undefined,
  kind: "people" | "groups",
  combined: boolean
) {
  const ordered = (key: "people" | "groups") => {
    const next = items.filter((item) => sidebarRowIsGroup(item) === (key === "groups")).map((item) => item.id);
    const visible = new Set(next);
    return [...next, ...(sidebar?.[key] ?? []).filter((id) => !visible.has(id))].slice(0, 500);
  };
  if (combined && kind === "people" && items.some(sidebarRowIsGroup)) {
    return { people: ordered("people"), groups: ordered("groups") };
  }
  return { [kind]: ordered(kind) };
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

export function sidebarSectionUnread(index: TTeamIndex, kind: "people" | "groups"): number {
  const hidden = hiddenSidebarRooms(index.sidebar);
  const rooms = index.rooms.filter((room) => isPeopleRoom(room) === (kind === "people") && !hidden.has(room.id));
  return unreadTotal(rooms);
}

export type NotificationItem =
  | { kind: "room"; id: string; room: TTeamRoom }
  | { kind: "request"; id: string; request: TTeamRequest }
  | { kind: "alert"; id: string; alert: TTeamAlert };

export function notificationRooms(rooms: TTeamRoom[]): TTeamRoom[] {
  return sortRooms(rooms.filter((room) => room.unread > 0 && !room.muted));
}

export function buildNotificationItems(index: TTeamIndex): NotificationItem[] {
  const requests = outstandingRequests(index.requests, index.me);
  const waiting = new Set(requests.map((request) => request.message_id));
  const rooms = notificationRooms(index.rooms).filter(
    (room) => room.unread > 1 || !room.last_message_id || !waiting.has(room.last_message_id)
  );
  const alerts = index.alerts ?? [];
  return [
    ...rooms.map((room) => ({ kind: "room" as const, id: `room:${room.id}`, room })),
    ...requests.map((request) => ({ kind: "request" as const, id: `request:${request.id}`, request })),
    ...alerts.map((alert) => ({ kind: "alert" as const, id: `alert:${alert.id}`, alert })),
  ];
}

/** One row per source; do not sum per-room unread into the badge. */
export function notificationBadgeCount(index: TTeamIndex): number {
  return buildNotificationItems(index).filter((item) => item.kind !== "request" || !item.request.read).length;
}

/** Badge clear is available only while the current user still has unread rows. */
export function canClearNotificationCount(index: TTeamIndex): boolean {
  return notificationBadgeCount(index) > 0;
}

export function alertHref(workspaceSlug: string, alert: TTeamAlert): string {
  if (alert.identifier) {
    const path = `/${workspaceSlug}/browse/${alert.identifier}/`;
    return alert.kind === "qa" ? `${path}#qa` : path;
  }
  if (alert.project_id && alert.issue_id) {
    return `/${workspaceSlug}/projects/${alert.project_id}/issues/${alert.issue_id}/`;
  }
  return peopleHref(workspaceSlug);
}

export function notificationItemHref(workspaceSlug: string, item: NotificationItem): string {
  if (item.kind === "room") return peopleHref(workspaceSlug, item.room.id);
  if (item.kind === "request") return requestAnswerHref(workspaceSlug, item.request);
  return alertHref(workspaceSlug, item.alert);
}

export function peopleSettingsHref(workspaceSlug: string): string {
  return `/${workspaceSlug}/people/?settings=1`;
}

export function markRoomReadId(room: TTeamRoom): number | null {
  const id = room.last_message_id;
  return typeof id === "number" && id > 0 ? id : null;
}

export function activeRoomIdFromPath(pathname: string): string | null {
  const parts = pathname.split("/").filter(Boolean);
  const peopleAt = parts.indexOf("people");
  if (peopleAt < 0 || peopleAt + 1 >= parts.length) return null;
  const roomId = parts[peopleAt + 1];
  return roomId || null;
}

export function snapshotRoomUnread(rooms: TTeamRoom[]): Map<string, number> {
  return new Map(rooms.map((room) => [room.id, room.unread]));
}

export type UnreadIncrease = { room: TTeamRoom };

export function roomUnreadIncreases(previous: Map<string, number> | null, rooms: TTeamRoom[]): UnreadIncrease[] {
  if (!previous) return [];
  const increases: UnreadIncrease[] = [];
  for (const room of rooms) {
    if (room.muted || room.unread <= 0) continue;
    const before = previous.get(room.id) ?? 0;
    if (room.unread > before) increases.push({ room });
  }
  return increases;
}

export function shouldInAppToast(increase: UnreadIncrease, activeRoomId: string | null): boolean {
  return increase.room.id !== activeRoomId;
}

export function inQuietHours(preferences: TTeamPreferences, zone?: string, at = new Date()): boolean {
  const { quiet_start: start, quiet_end: end } = preferences;
  if (!start || !end || start === end) return false;
  try {
    const local = new Intl.DateTimeFormat("en-GB", {
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      timeZone: zone || "UTC",
    }).format(at);
    return start < end ? local >= start && local < end : local >= start || local < end;
  } catch {
    return true;
  }
}

export function shouldOsNotify(
  preferencesPush: boolean,
  permission: NotificationPermission | "unsupported",
  documentHidden: boolean
): boolean {
  return preferencesPush && permission === "granted" && documentHidden;
}

export function osNotificationBody(): string {
  return "You have new team messages.";
}

export function roomToastTitle(room: TTeamRoom, people: TTeamIndex["people"], me: string): string {
  return roomLabel(room, people, me);
}
