/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import type { Check, Issue, Message, Module, Person, Room, Team } from "./contracts";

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
export function issueRoute(project: string, issue: string) {
  return isId(project) && isId(issue) ? "/item?project=" + project + "&issue=" + issue : "/projects";
}
/** Project identifier and numeric sequence, matching browse URLs and the work-items lookup route. */
export function parseWorkItemRef(segment: string): string | null {
  const token = segment.replace(/\/$/, "");
  const match = /^([^-]+)-(\d+)$/.exec(token);
  return match ? match[1] + "-" + match[2] : null;
}
export function browseRoute(workItem: string) {
  const ref = parseWorkItemRef(workItem);
  return ref ? "/browse?item=" + encodeURIComponent(ref) : "/";
}
export function pushRoute(data: Record<string, unknown>, slug: string): string | null {
  if (data.slug !== slug) return null;
  if (isId(data.room_id)) return roomRoute(data.room_id, Number(data.message_id));
  if (isId(data.project_id) && isId(data.issue_id)) return issueRoute(data.project_id, data.issue_id);
  return null;
}

function workspaceWebPath(parts: string[], url: URL): string | null {
  if (parts[0] === "browse" && parts[1]) return browseRoute(parts[1]);
  if (parts[0] === "people") {
    if (isId(parts[1])) return roomRoute(parts[1], url.searchParams.get("message"));
    const user = url.searchParams.get("user");
    if (isId(user)) return "/profile?user=" + user;
    const project = url.searchParams.get("project");
    if (isId(project)) return "/project?project=" + project;
    return "/people";
  }
  if (parts[0] === "projects" && isId(parts[1])) {
    if (parts[2] === "issues" && isId(parts[3])) return issueRoute(parts[1], parts[3]);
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
export function newestFirst(pages: { messages: Message[] }[]) {
  const unique = new Map<number, Message>();
  for (const page of pages) for (const item of page.messages) if (!unique.has(item.id)) unique.set(item.id, item);
  return [...unique.values()].sort((a, b) => b.id - a.id);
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
export function checkAction(check: Check, me: string, canTest: boolean, available: boolean) {
  if (!available || !canTest) return null;
  if (check.status === "claimed") return check.tester_id === me ? "result" : null;
  return ["untested", "retest", "blocked"].includes(check.status) ? "claim" : null;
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
