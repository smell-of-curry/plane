/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import type {
  Check,
  Issue,
  LocalDraft,
  Message,
  Module,
  Outgoing,
  Person,
  Project,
  Review,
  ReviewRecord,
  Room,
  Team,
} from "./contracts";

export type Deployment = { origin: string; slug: string };
export const isId = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value);
const messageParam = (id: unknown) => {
  const number = Number(id);
  return Number.isSafeInteger(number) && number > 0 ? "&message=" + number : "";
};
export function roomRoute(id: string, message?: number | string | null) {
  return isId(id) ? "/chat?room=" + id + messageParam(message) : "/people";
}
export function issueRoute(project: string, issue: string, openChecks = false) {
  if (!isId(project) || !isId(issue)) return "/projects";
  const screen = openChecks ? "/review" : "/item";
  return screen + "?project=" + project + "&issue=" + issue;
}
/** Project identifier and numeric sequence, matching browse URLs and the work-items lookup route. */
export function parseWorkItemRef(segment: string): string | null {
  const token = segment.replace(/\/$/, "");
  const match = /^([^-]+)-(\d+)$/.exec(token);
  return match ? match[1] + "-" + match[2] : null;
}
export function browseRoute(workItem: string, openChecks = false) {
  const ref = parseWorkItemRef(workItem);
  return ref ? "/browse?item=" + encodeURIComponent(ref) + (openChecks ? "&view=qa" : "") : "/";
}
export function pushRoute(data: Record<string, unknown>, slug: string): string | null {
  if (data.slug !== slug) return null;
  if (isId(data.room_id)) return roomRoute(data.room_id, Number(data.message_id));
  if (isId(data.project_id) && isId(data.issue_id))
    return issueRoute(data.project_id, data.issue_id, data.kind === "qa");
  return null;
}

function workspaceWebPath(parts: string[], url: URL): string | null {
  if (parts[0] === "browse" && parts[1]) return browseRoute(parts[1], url.hash === "#qa");
  if (parts[0] === "people") {
    if (isId(parts[1])) return roomRoute(parts[1], url.searchParams.get("message"));
    const user = url.searchParams.get("user");
    if (isId(user)) return "/profile?user=" + user;
    const project = url.searchParams.get("project");
    if (isId(project)) return "/project?project=" + project;
    return "/people";
  }
  if (parts[0] === "projects" && isId(parts[1])) {
    if (parts[2] === "issues" && isId(parts[3])) return issueRoute(parts[1], parts[3], url.hash === "#qa");
    if (parts[2] === "issues") return "/board?project=" + parts[1];
    if (parts[2] === "pages" && isId(parts[3])) return "/page?project=" + parts[1] + "&page=" + parts[3];
    if (parts[2] === "pages") return "/pages?project=" + parts[1];
    if (parts[2] === "cycles") return "/cycles?project=" + parts[1] + (isId(parts[3]) ? "&cycle=" + parts[3] : "");
    if (parts[2] === "modules" && isId(parts[3])) return "/board?project=" + parts[1] + "&module=" + parts[3];
    return "/project?project=" + parts[1];
  }
  return null;
}

// Native links only navigate to authorized screens. No write or in-app decision is encoded in a link.
export function externalRoute(path: string, deployment: Deployment, scheme: string): string {
  try {
    const url = new URL(path, deployment.origin);
    const custom = url.protocol === scheme + ":";
    if (url.username || url.password || (!custom && url.origin !== deployment.origin)) return "/";
    const parts = (custom ? [url.host, ...url.pathname.split("/")] : url.pathname.split("/")).filter(Boolean);
    if (custom) {
      if (parts.shift() !== deployment.slug) return "/";
      return workspaceWebPath(parts, url) ?? "/";
    }
    if (parts[0] === deployment.slug) {
      parts.shift();
      return workspaceWebPath(parts, url) ?? "/";
    }
    if (parts[0] === "browse" || parts[0] === "people" || parts[0] === "projects")
      return workspaceWebPath(parts, url) ?? "/";
  } catch {
    return "/";
  }
  return "/";
}

export function localUrl(input: string | null | undefined, origin: string) {
  if (!input) return null;
  try {
    const url = new URL(input, origin);
    return url.origin === origin && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

export function visibleName(room: Room, team: Team) {
  if (room.kind === "direct") {
    const peer = room.members.find((id) => id !== team.me);
    return team.people.find((p) => p.id === peer)?.name || room.name || "Conversation";
  }
  return room.name || team.projects.find((p) => p.id === room.project_id)?.name || "Group";
}

export const compareRooms = (a: Room, b: Room) =>
  Number(b.pinned) - Number(a.pinned) ||
  Number(b.unread > 0 && !b.muted) - Number(a.unread > 0 && !a.muted) ||
  b.updated_at.localeCompare(a.updated_at);

export type PeopleEntry =
  | { kind: "heading"; title: string }
  | { kind: "person"; person: Person; room?: Room; pinned: boolean }
  | { kind: "room"; room: Room }
  | { kind: "project"; project: Project };

export function peopleEntries(team: Team, query: string, mode: "all" | "chats" | "directory"): PeopleEntry[] {
  const needle = query.trim().toLowerCase();
  const matches = (value: string) => value.toLowerCase().includes(needle);
  const members = team.people.filter((p) =>
    matches([p.name, p.skills, p.role, p.focus, p.team, p.automated ? "agent" : "", p.availability].join(" "))
  );
  const contacts = new Set(members.map((p) => p.id));
  const pins = new Set(team.sidebar?.pins);
  const order = new Map<string, number>();
  const first = team.sidebar?.sections?.find((s) => s === "people" || s === "groups");
  const sections = first === "people" ? (["people", "groups"] as const) : (["groups", "people"] as const);
  for (const key of sections) for (const id of team.sidebar?.[key] ?? []) order.set(id, order.size);
  const rank = (id: string) => order.get(id) ?? Infinity;
  type Row = { id: string; entry: PeopleEntry };
  const direct = new Map<string, Room>();
  const seen = new Set<string>();
  const listedProjects = new Set<string>();
  const pinned: Row[] = [],
    chats: Row[] = [],
    directory: Row[] = [],
    projects: Row[] = [];
  const orderedRooms = [...team.rooms];
  orderedRooms.sort(compareRooms);
  for (const room of orderedRooms) {
    const peer = room.kind === "direct" ? room.members.find((id) => id !== team.me) : undefined;
    if (peer) direct.set(peer, room);
    if (mode === "directory") continue;
    if (room.kind !== "group" && room.has_messages === false && !room.pinned && !room.unread) continue;
    if (needle && !(peer && contacts.has(peer)) && !matches(visibleName(room, team) + " " + room.preview)) continue;
    if (peer) seen.add(peer);
    if (room.kind === "project" && room.project_id) listedProjects.add(room.project_id);
    (room.pinned ? pinned : chats).push({ id: peer ?? room.id, entry: { kind: "room", room } });
  }
  if (mode !== "chats") {
    for (const person of members) {
      if (seen.has(person.id)) continue;
      const room = direct.get(person.id);
      const saved = room?.pinned ?? pins.has(person.id);
      (saved ? pinned : directory).push({ id: person.id, entry: { kind: "person", person, room, pinned: saved } });
    }
  }
  if (needle && mode !== "directory") {
    for (const project of team.projects) {
      if (!listedProjects.has(project.id) && matches(project.name + " " + project.identifier))
        projects.push({ id: project.id, entry: { kind: "project", project } });
    }
  }
  const rows: PeopleEntry[] = [];
  function section(title: string, items: Row[]) {
    if (!items.length) return;
    rows.push({ kind: "heading", title });
    items.sort((a, b) => rank(a.id) - rank(b.id));
    for (const item of items) rows.push(item.entry);
  }
  section("Pinned", pinned);
  section("Conversations", chats);
  section("Start a project discussion", projects);
  section("Directory", directory);
  return rows;
}

export function mentions(text: string, people: Person[]) {
  const lower = text.toLowerCase();
  return people
    .filter((p) => {
      if (!p.name.trim()) return false;
      const target = "@" + p.name.toLowerCase();
      let at = lower.indexOf(target);
      while (at >= 0) {
        const before = lower[at - 1];
        const after = lower[at + target.length];
        if ((!before || /[\s([,]/.test(before)) && (!after || /[\s.,!?:;)\]]/.test(after))) return true;
        at = lower.indexOf(target, at + 1);
      }
      return false;
    })
    .map((person) => person.id);
}
export function hasDraft(draft: Outgoing) {
  return !!(draft.text || draft.files.length || draft.parent_id || draft.request);
}

export function beginSend(draft: LocalDraft, blank: Outgoing) {
  const { unsent, ...editing } = draft;
  // Retries send the original payload with its original client ID.
  return unsent ? { ...editing, unsent } : { ...blank, unsent: editing };
}

export function finishSend(draft: LocalDraft, confirmed: boolean): LocalDraft {
  const { unsent, ...editing } = draft;
  if (confirmed || !unsent) return editing;
  return hasDraft(editing) ? draft : unsent;
}

export function chronologicalMessages(pages: { messages: Message[] }[]) {
  const unique = new Map<number, Message>();
  for (const page of pages) for (const item of page.messages) if (!unique.has(item.id)) unique.set(item.id, item);
  const messages = [...unique.values()];
  messages.sort((a, b) => a.id - b.id);
  return messages;
}

// Both numbers are in window coordinates. Android may have already resized
// some or all of this view, even with the same soft-input mode.
export function keyboardOverlap(viewBottom: number, keyboardTop: number) {
  return keyboardTop > 0 ? Math.max(0, viewBottom - keyboardTop) : 0;
}

// Short conversations start at the top. On longer ones use the list's measured
// content and viewport, including any "Earlier messages" header.
export function latestOffset(content: number, viewport: number) {
  if (viewport <= 0 || content <= 0) return null;
  return Math.max(0, content - viewport);
}

// Follow a live conversation until the reader scrolls back into history.
export function nearLatest(content: number, viewport: number, offset: number) {
  return content - (offset + viewport) <= 44;
}

export function moduleSummary(module: Module) {
  const status = module.status.charAt(0).toUpperCase() + module.status.slice(1).replaceAll("-", " ");
  const total = module.total_issues;
  if (total === undefined) return status;
  if (!total) return status + " · No work items";
  if (module.completed_issues === undefined)
    return status + " · " + total + (total === 1 ? " work item" : " work items");
  return status + " · " + module.completed_issues + " of " + total + " complete";
}

export function itemTitle(issue: Pick<Issue, "module_ids" | "name">, modules: Module[]) {
  const module = modules.find((entry) => issue.module_ids?.includes(entry.id));
  return module ? module.name + " · " + issue.name : issue.name;
}

export function plainText(value: string | undefined) {
  return (value || "")
    .replace(/<br\s*\/?>|<\/(?:p|div|li|h[1-6])>/gi, "\n")
    .replace(/<[^>]*>/g, "")
    .replace(
      /&(lt|gt|amp|quot|#39|nbsp);/g,
      (_, key: string) =>
        (({ lt: "<", gt: ">", amp: "&", quot: '"', "#39": "'", nbsp: " " }) as Record<string, string>)[key]
    )
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
export const description = (text: string) =>
  "<p>" +
  text.trim().replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\n/g, "<br>") +
  "</p>";
export function latestAnswer(records: ReviewRecord[] = []) {
  const row = records.find((entry) => entry.action === "clarify");
  const value = row?.details.answer;
  return row && typeof value === "string" && value.trim()
    ? { actor: row.actor, at: row.at, answer: value.trim() }
    : null;
}

export function checkAction(check: Check, me: string, canTest: boolean, available: boolean, questions = "") {
  if (!available || !canTest) return null;
  if (check.status === "claimed") return check.tester_id === me ? "result" : null;
  if (questions) return null;
  return ["untested", "partial", "retest", "blocked"].includes(check.status) ? "claim" : null;
}
export function canAddContext(canTest: boolean, available: boolean, current: boolean) {
  return !!(canTest && available && current);
}
export function contextReady(actual: string, evidence?: unknown) {
  return !!(actual.trim() || evidence);
}
const resultActions = ["carried", "passed", "partial", "failed", "blocked", "exception"];
export function latestResult(records: Check["records"] = []) {
  return records.find((entry) => resultActions.includes(entry.action)) ?? null;
}
export function latestContext(records: Check["records"] = []) {
  return records.find((entry) => entry.action === "context") ?? null;
}
export function recordNote(details: Check["records"][number]["details"] | undefined, key: string) {
  const value = details?.[key];
  return typeof value === "string" ? value.trim() : "";
}
export function reviewProgress(build: NonNullable<Review["build"]>, me: string, canTest: boolean) {
  const checks = build.checks;
  const passed = checks.filter(({ status }) => status === "passed").length;
  const exceptions = checks.filter(({ status }) => status === "exception").length;
  const pending = checks.length - passed - exceptions;
  const current = !build.approved_at && !build.superseded_at;
  const canWork = current && build.available && canTest;
  const mine = canWork && checks.some((check) => check.status === "claimed" && check.tester_id === me);
  const canStart =
    canWork && !build.questions && checks.some((check) => checkAction(check, me, true, true) === "claim");
  const resourcePending = !!build.prs?.some((p) => p.role === "res" && p.ci !== "success");
  const complete = checks.length > 0 && pending === 0;
  return {
    passed,
    exceptions,
    current,
    mine,
    canStart,
    resourcePending,
    complete,
    canApprove: canWork && complete && !resourcePending && !build.questions,
    devices: [...new Set(checks.map((check) => check.platform).filter((device) => device !== "Any"))],
  };
}
export const validHour = (time: string) => !time || /^([01]\d|2[0-3]):[0-5]\d$/.test(time);
export function quiet(time: string, start: string, end: string) {
  if (!start || !end || !validHour(start) || !validHour(end) || start === end) return false;
  return start < end ? time >= start && time < end : time >= start || time < end;
}
export function foregroundChange(previous: Team, team: Team, openRoom?: string, time = new Date()) {
  if (!team.preferences.push || team.me !== previous.me) return null;
  const zone = team.people.find((p) => p.id === team.me)?.timezone || "UTC";
  let local;
  try {
    local = new Intl.DateTimeFormat("en-GB", {
      timeZone: zone,
      hourCycle: "h23",
      hour: "2-digit",
      minute: "2-digit",
    }).format(time);
  } catch {
    return null;
  }
  if (quiet(local, team.preferences.quiet_start, team.preferences.quiet_end)) return null;
  const known = new Set(previous.alerts?.map((alert) => alert.id));
  if (team.alerts?.some((alert) => !known.has(alert.id))) return "/work";
  const read = new Map(previous.rooms.map((room) => [room.id, room.unread]));
  const fresh = team.rooms.filter(
    (room) => !room.muted && room.id !== openRoom && room.unread > (read.get(room.id) || 0)
  );
  return fresh.length > 1 ? "/people" : fresh.length === 1 ? roomRoute(fresh[0].id) : null;
}
export function lineEvent(input: string) {
  const lines = input.replace(/\r\n/g, "\n").split("\n\n");
  const rest = lines.pop() || "";
  return {
    rest: rest.slice(-4000),
    refresh: lines.some((frame) => frame.split("\n").some((line) => line.startsWith("data:"))),
  };
}
export function relativeDate(iso: string) {
  const date = new Date(iso);
  const delta = Date.now() - date.valueOf();
  if (!Number.isFinite(delta)) return "";
  if (delta < 60_000) return "Now";
  if (delta < 3_600_000) return Math.floor(delta / 60_000) + "m";
  if (delta < 86_400_000) return Math.floor(delta / 3_600_000) + "h";
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
