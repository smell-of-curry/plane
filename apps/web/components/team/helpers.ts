/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import type {
  TeamDiscussionLink,
  TeamIndex,
  TeamMessage,
  TeamPerson,
  TeamPreferences,
  TeamProject,
  TeamRoom,
} from "./types";

export const TEAM_REFRESH_EVENT = "team:refresh";

export const teamIndexKey = (workspaceSlug: string) => `/api/workspaces/${workspaceSlug}/team/index/`;

export const teamProfileKey = (workspaceSlug: string, userId: string) =>
  `/api/workspaces/${workspaceSlug}/team/profile/${userId}/`;

export const teamMessagesKey = (
  workspaceSlug: string,
  roomId: string,
  params?: { before?: number; q?: string; around?: number }
) => {
  const search = new URLSearchParams();
  if (params?.before != null) search.set("before", String(params.before));
  if (params?.around != null) search.set("around", String(params.around));
  if (params?.q) search.set("q", params.q);
  const query = search.toString();
  return `/api/workspaces/${workspaceSlug}/team/rooms/${roomId}/messages/${query ? `?${query}` : ""}`;
};

export const peoplePath = (workspaceSlug: string, roomId?: string, query?: Record<string, string | undefined>) => {
  const path = roomId ? `/${workspaceSlug}/people/${roomId}/` : `/${workspaceSlug}/people/`;
  if (!query) return path;
  const search = new URLSearchParams();
  Object.entries(query).forEach(([key, value]) => {
    if (value) search.set(key, value);
  });
  const qs = search.toString();
  return qs ? `${path}?${qs}` : path;
};

export const itemPath = (workspaceSlug: string, identifier: string) => `/${workspaceSlug}/browse/${identifier}/`;

export const discussionLinkPath = (workspaceSlug: string, link: TeamDiscussionLink) =>
  peoplePath(workspaceSlug, link.room_id, { message: String(link.message_id) });

export const parseMessageId = (value: string | null | undefined) => {
  if (!value) return null;
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
};

export const resolveAttemptKey = (user?: string, project?: string) => `${user ?? ""}:${project ?? ""}`;

export const shouldResolveDeepLink = (
  roomId: string | undefined,
  user: string | undefined,
  project: string | undefined,
  failedKey: string | null
) => Boolean(!roomId && (user || project) && failedKey !== resolveAttemptKey(user, project));

type PersonLookup = TeamPerson[] | ReadonlyMap<string, TeamPerson>;

export const personById = (people: PersonLookup, id: string) =>
  Array.isArray(people) ? people.find((person) => person.id === id) : people.get(id);

export const personName = (people: PersonLookup, id: string, fallback = "Someone") =>
  personById(people, id)?.name || fallback;

export const filterPeople = (people: TeamPerson[], query: string, excludeId?: string) => {
  const needle = query.trim().toLowerCase();
  return people.filter((person) => {
    if (excludeId && person.id === excludeId) return false;
    if (!needle) return true;
    return [person.name, person.role, person.team, person.skills, person.focus]
      .join(" ")
      .toLowerCase()
      .includes(needle);
  });
};

export const isWorkDirect = (room: TeamRoom) =>
  room.kind === "direct" && Boolean(room.project_id || room.purpose === "work");

export const roomContextLabel = (room: TeamRoom, projects: TeamProject[] = []) => {
  if (room.kind === "direct") {
    if (isWorkDirect(room)) {
      const project = projects.find((entry) => entry.id === room.project_id);
      return project ? `Work message · ${project.identifier}` : "Work message";
    }
    return "Direct message";
  }
  if (room.kind === "group") return room.project_id ? "Project group" : "Group";
  if (room.kind === "project") return "Project conversation";
  return "Work item discussion";
};

export const mentionsMe = (message: TeamMessage, me: string) => !message.deleted && message.mentions.includes(me);

export const roomDisplayName = (room: TeamRoom, people: PersonLookup, me: string) => {
  if (room.name) return room.name;
  if (room.kind === "direct") {
    const otherId = room.members.find((id) => id !== me) ?? room.members[0];
    return personName(people, otherId, "Direct message");
  }
  if (room.kind === "group") return "Group";
  if (room.kind === "project") return "Project";
  return "Work item";
};

export const sortRooms = (rooms: TeamRoom[]) =>
  [...rooms].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime();
  });

export const extractMentions = (text: string, people: TeamPerson[]) => {
  const names = people.filter((person) => person.name).sort((a, b) => b.name.length - a.name.length);
  const ids = new Set<string>();
  const lower = text.toLowerCase();
  for (const match of text.matchAll(/(?:^|\s)@/g)) {
    const start = match.index + match[0].length;
    const chosen = names.find(
      ({ name }) =>
        lower.startsWith(name.toLowerCase(), start) && /^(?:\s|$|[.,!?])/.test(text.slice(start + name.length))
    );
    if (
      chosen &&
      !names.some((entry) => entry.id !== chosen.id && entry.name.toLowerCase() === chosen.name.toLowerCase())
    ) {
      ids.add(chosen.id);
    }
  }
  return [...ids];
};

export const mentionQueryAtCursor = (text: string, cursor: number) => {
  const before = text.slice(0, cursor);
  const match = before.match(/(^|\s)@([^\s@]*)$/);
  if (!match) return null;
  return { start: before.length - match[2].length - 1, query: match[2] };
};

export const insertMention = (text: string, cursor: number, name: string) => {
  const mention = mentionQueryAtCursor(text, cursor);
  if (!mention) return { text, cursor };
  const next = `${text.slice(0, mention.start)}@${name} ${text.slice(cursor)}`;
  return { text: next, cursor: mention.start + name.length + 2 };
};

export const isImageType = (type: string) => type.startsWith("image/");

const VIDEO_TYPES = new Set(["video/mp4", "video/webm", "video/quicktime"]);
const VIDEO_EXT = /\.(mp4|webm|mov)$/i;
const WORK_ITEM_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WORK_ITEM_IDENTIFIER = /^([A-Za-z][A-Za-z0-9]{0,11})-(\d+)$/;

export const isVideoType = (type: string, name = "") => VIDEO_TYPES.has(type) || VIDEO_EXT.test(name);

export const replyCountLabel = (count: number) => (count === 1 ? "1 reply" : `${count} replies`);

export const isPublicProjectRoom = (room: TeamRoom) => room.kind === "project" || room.kind === "issue";

export const canCreateWorkItem = (room: TeamRoom, mine: boolean) => mine || isPublicProjectRoom(room);

export const defaultShareProjectId = (projects: TeamProject[], relatedProjectId?: string | null) => {
  if (relatedProjectId && projects.some((project) => project.id === relatedProjectId)) return relatedProjectId;
  return projects[0]?.id ?? "";
};

const normalizeWorkItemIdentifier = (value: string) => {
  const match = value.match(WORK_ITEM_IDENTIFIER);
  return match ? `${match[1].toUpperCase()}-${match[2]}` : null;
};

export const parseWorkItemRef = (raw: string) => {
  const value = raw.trim();
  if (!value) return null;
  if (WORK_ITEM_UUID.test(value)) return value;
  const identifier = normalizeWorkItemIdentifier(value);
  if (identifier) return identifier;
  try {
    const url = value.includes("://") ? new URL(value) : new URL(value, "https://plane.local");
    const browse = url.pathname.match(/\/browse\/([A-Za-z][A-Za-z0-9]{0,11}-\d+)\/?$/i);
    if (browse) return normalizeWorkItemIdentifier(browse[1]);
    const issue = url.pathname.match(/\/issues\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/?$/i);
    if (issue) return issue[1];
  } catch {
    return null;
  }
  return null;
};

export type MessageTextPart =
  | { kind: "text"; value: string }
  | { kind: "mention"; value: string }
  | { kind: "item"; value: string; identifier: string };

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const messageTextParts = (text: string, mentionNames: string[]): MessageTextPart[] => {
  type Hit = { start: number; end: number; part: MessageTextPart };
  const hits: Hit[] = [];
  const names = mentionNames.filter(Boolean).sort((a, b) => b.length - a.length);
  if (names.length > 0) {
    const mentionPattern = new RegExp(`@(?:${names.map(escapeRegExp).join("|")})`, "gi");
    for (const match of text.matchAll(mentionPattern)) {
      const start = match.index ?? 0;
      hits.push({ start, end: start + match[0].length, part: { kind: "mention", value: match[0] } });
    }
  }
  const itemPattern = /\b([A-Za-z][A-Za-z0-9]{0,11}-\d+)\b/g;
  for (const match of text.matchAll(itemPattern)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    if (hits.some((hit) => start < hit.end && end > hit.start)) continue;
    const identifier = normalizeWorkItemIdentifier(match[1]);
    if (!identifier) continue;
    hits.push({ start, end, part: { kind: "item", value: match[0], identifier } });
  }
  hits.sort((a, b) => a.start - b.start);
  const parts: MessageTextPart[] = [];
  let cursor = 0;
  hits.forEach((hit) => {
    if (hit.start > cursor) parts.push({ kind: "text", value: text.slice(cursor, hit.start) });
    parts.push(hit.part);
    cursor = hit.end;
  });
  if (cursor < text.length) parts.push({ kind: "text", value: text.slice(cursor) });
  return parts.length > 0 ? parts : [{ kind: "text", value: text }];
};

export const isQuietClock = (value: string) => value === "" || /^([01]\d|2[0-3]):[0-5]\d$/.test(value);

export const preferencesAreValid = (preferences: TeamPreferences) =>
  isQuietClock(preferences.quiet_start) && isQuietClock(preferences.quiet_end);

export const errorDetail = (error: unknown, fallback = "Something went wrong.") => {
  if (!error || typeof error !== "object") return fallback;
  const data = error as { detail?: string; response?: { data?: { detail?: string } } };
  return data.detail || data.response?.data?.detail || fallback;
};

export const errorStatus = (error: unknown) => {
  if (!error || typeof error !== "object") return undefined;
  const data = error as { status?: number; response?: { status?: number } };
  return data.status ?? data.response?.status;
};

export const isForbiddenError = (error: unknown) => {
  const status = errorStatus(error);
  if (status === 401 || status === 403) return true;
  return /membership required|not authorized|permission denied|forbidden/i.test(errorDetail(error, ""));
};

export const shouldRetryTeamError = (error: unknown) => {
  const status = errorStatus(error);
  if (status === 401 || status === 403 || status === 404) return false;
  return !isForbiddenError(error);
};

export const nextReadPointer = (current: number, viewedIds: number[]) =>
  viewedIds.reduce((max, id) => (Number.isInteger(id) && id > max ? id : max), current);

export const mergeMessages = (current: TeamMessage[], incoming: TeamMessage[]) => {
  const byId = new Map<number, TeamMessage>();
  [...current, ...incoming].forEach((message) => byId.set(message.id, message));
  return [...byId.values()].sort((a, b) => a.id - b.id);
};

/** Earlier pages are not refetched, so blank anything the server has since removed. */
export const redactRemoved = (messages: TeamMessage[], removed: number[] = []): TeamMessage[] => {
  if (removed.length === 0) return messages;
  const ids = new Set(removed);
  return messages.map((message) =>
    ids.has(message.id) && !message.deleted
      ? { ...message, deleted: true, text: "", mentions: [], reactions: {}, files: [], item: null, request: null }
      : message
  );
};

/** Mirrors the server rule: authors delete their own messages, workspace admins delete any in their rooms. */
export const canDeleteMessage = (message: TeamMessage, index: Pick<TeamIndex, "me" | "admin">) =>
  !message.deleted && (message.author_id === index.me || index.admin);

export function topLevelMessages(
  messages: TeamMessage[],
  options: { direct?: boolean; search?: boolean; focus?: number | null } = {}
) {
  // Private replies belong in the visible conversation. A search or an older page can
  // also contain a reply without its parent. Never turn a real match into an empty page.
  if (options.direct || options.search) return messages;
  const present = new Set(messages.map((message) => message.id));
  return messages.filter(
    (message) => message.parent_id == null || message.id === options.focus || !present.has(message.parent_id)
  );
}

export const threadReplies = (messages: TeamMessage[], parentId: number) =>
  messages.filter((message) => message.parent_id === parentId);

export const lastVisibleMessageId = (messages: TeamMessage[]) =>
  messages.reduce<number | undefined>(
    (max, message) => (max == null || message.id > max ? message.id : max),
    undefined
  );

export const shareExcerptText = (excerpt: string) => excerpt.trim();

export const containsRoomLink = (text: string, workspaceSlug: string, roomId: string) => {
  const path = `/${workspaceSlug}/people/${roomId}`;
  return text.includes(path) || text.includes(`/people/${roomId}`);
};

export const reviewedShareSummary = (summary: string, workspaceSlug: string, roomId: string) => {
  const text = shareExcerptText(summary);
  if (!text || containsRoomLink(text, workspaceSlug, roomId)) return "";
  return text;
};

export const namesForIds = (people: TeamPerson[], ids: string[], me?: string) =>
  ids
    .filter((id) => id !== me)
    .map((id) => personName(people, id))
    .filter(Boolean);

export const presenceLabel = (people: TeamPerson[], ids: string[], me: string, verb: string) => {
  const names = namesForIds(people, ids, me);
  if (names.length === 0) return "";
  if (names.length === 1) return `${names[0]} is ${verb}`;
  if (names.length === 2) return `${names[0]} and ${names[1]} are ${verb}`;
  return `${names[0]} and ${names.length - 1} others are ${verb}`;
};

export const findDirectRoom = (rooms: TeamRoom[], me: string, otherId: string) =>
  rooms.find(
    (room) =>
      room.kind === "direct" && room.members.includes(me) && room.members.includes(otherId) && room.members.length <= 2
  );

export const findProjectRoom = (rooms: TeamRoom[], projectId: string) =>
  rooms.find((room) => room.kind === "project" && room.project_id === projectId);

export const findIssueRoom = (rooms: TeamRoom[], issueId: string) =>
  rooms.find((room) => room.kind === "issue" && room.issue_id === issueId);

export const myOpenRequests = (index: TeamIndex) =>
  index.requests.filter((request) => request.recipient_id === index.me);

/** Snapshot ephemeral drag/clipboard data before the event or file input is cleared. */
export function attachmentFiles(transfer: DataTransfer): File[] {
  const files = Array.from(transfer.files ?? []);
  if (files.length) return files;
  return Array.from(transfer.items ?? []).flatMap((item) => {
    const file = item.kind === "file" && item.getAsFile();
    return file ? [file] : [];
  });
}

export function attachmentProblem(files: File[], maxBytes: number) {
  if (files.length > 8) return "count";
  if (files.some((file) => !file.size)) return "empty";
  if (files.reduce((total, file) => total + file.size, 0) > maxBytes) return "size";
  return null;
}
