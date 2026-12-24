/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import type { Check, Feed, History, Issue, IssuePage, Item, Module, Profile, Review, State, Team } from "./contracts";

let active = false;

const person = {
  id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  name: "Alex Morgan",
  avatar: null,
  role: "Product Designer",
  team: "Product",
  skills: "UX, prototyping",
  focus: "Reviewing the new onboarding flow",
  availability: "Available",
  timezone: "UTC",
  backup: "",
  automated: false,
  owner: "",
  permissions: "view,comment,work",
  paused: false,
  projects: ["cccccccc-cccc-4ccc-8ccc-cccccccccccc"],
};
export const demoTeam: Team = {
  me: person.id,
  admin: false,
  people: [person, { ...person, id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", name: "Sam Rivera", role: "Engineer" }],
  projects: [{ id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", name: "Atlas Mobile", identifier: "ATL" }],
  rooms: [
    {
      id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      name: "Atlas Mobile team",
      kind: "group",
      project_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      issue_id: null,
      members: [person.id, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"],
      pinned: false,
      muted: false,
      unread: 0,
      updated_at: "2026-12-22T12:00:00Z",
      preview: "The latest build is ready for review.",
      working: [],
      typing: [],
    },
  ],
  requests: [],
  preferences: { email: false, push: false, digest: false, quiet_start: "", quiet_end: "" },
};

const states: State[] = [
  { id: "44444444-4444-4444-8444-444444444444", name: "Backlog", sequence: 100, color: "#8c8c8c", group: "backlog" },
  {
    id: "55555555-5555-4555-8555-555555555555",
    name: "In Progress",
    sequence: 200,
    color: "#5488ff",
    group: "started",
  },
  { id: "66666666-6666-4666-8666-666666666666", name: "Done", sequence: 300, color: "#31a36b", group: "completed" },
];
const modules: Module[] = [
  {
    id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
    name: "Mobile review",
    status: "started",
    completed_issues: 1,
    total_issues: 3,
  },
];
const demoCycle = {
  id: "10101010-1010-4010-8010-101010101010", name: "December sprint", status: "CURRENT",
  total_issues: 1, completed_issues: 0, project_id: demoTeam.projects[0].id,
};
const demoFolder = { id: "20202020-2020-4020-8020-202020202020", name: "Design notes", node_type: "folder" };
const demoPage = {
  id: "30303030-3030-4030-8030-303030303030", name: "Welcome screen checklist", node_type: "page",
  parent: demoFolder.id, access: 0, is_locked: false,
  description_html: "<h2>What to test</h2><p>Open the <strong>welcome screen</strong> on your phone.</p><ul><li><p>Read the heading.</p></li><li><p>Check both buttons are visible.</p></li></ul>",
};
const issue: Issue = {
  cycle_id: demoCycle.id,
  id: "ffffffff-ffff-4fff-8fff-ffffffffffff",
  project_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  sequence_id: 24,
  name: "Verify the welcome screen",
  description_html: "<p>Check the welcome screen on your phone.</p>",
  state_id: "55555555-5555-4555-8555-555555555555",
  module_ids: ["eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"],
  assignee_ids: [person.id],
  priority: "medium",
  updated_at: "2026-12-22T12:00:00Z",
};
const workItem: Item = {
  id: issue.id,
  name: issue.name,
  identifier: "ATL-" + issue.sequence_id,
  project_id: issue.project_id,
  state: "In Progress",
};
const checks: Check[] = [
  {
    id: "11111111-1111-4111-8111-111111111111",
    action: "Open the app while signed out",
    expected: "The welcome screen appears and Try a demo opens the sample workspace.",
    setup: "Fresh app launch",
    platform: "Mobile",
    players: 1,
    status: "untested",
    tester_id: null,
    tester: null,
    records: [],
    bug: null,
  },
];
const review: Review = {
  enabled: true,
  issue_id: issue.id,
  name: "Welcome screen",
  can_test: false,
  can_manage: false,
  can_release: false,
  history: [],
  build: {
    id: "22222222-2222-4222-8222-222222222222",
    server: "Local demo",
    join: "",
    available: true,
    reason: "",
    beh: "demo",
    res: "demo",
    change: "Review the local demo navigation.",
    risks: "No network or account changes.",
    questions: "",
    approved_at: null,
    approved_by: null,
    superseded_at: null,
    release: null,
    checks,
  },
};
const message = {
  id: 1,
  room_id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
  author_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  text: "The latest build is ready for review.",
  created_at: "2026-12-22T12:00:00Z",
  edited_at: null,
  deleted: false,
  parent_id: null,
  mentions: [],
  reactions: {},
  files: [],
  item: null,
  request: null,
};
let replies = [message];
export const setDemoMode = (value: boolean) => {
  active = value;
  if (!value) replies = [message];
};
export const isDemoMode = () => active;
export function demoReply(roomId: string, text: string) {
  const reply = {
    ...message,
    id: replies.length + 1,
    room_id: roomId,
    author_id: demoTeam.me,
    text,
    created_at: new Date().toISOString(),
  };
  replies = [...replies, reply];
  return reply;
}
const feed: Feed = {
  last_visit: null,
  posts: [
    {
      id: "33333333-3333-4333-8333-333333333333",
      author_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      project_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      text: "Welcome to the Atlas Mobile demo. Explore the board and sample QA checklist.",
      created_at: "2026-12-22T12:00:00Z",
      kind: "update",
      item: null,
      room_id: null,
      message_id: null,
    },
  ],
};

const uuid = "[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}";
const slug = "[A-Za-z0-9_-]+";
const projectId = demoTeam.projects[0].id;
const roomId = demoTeam.rooms[0].id;

function split(path: string) {
  const cut = path.indexOf("?");
  return {
    pathname: cut >= 0 ? path.slice(0, cut) : path,
    query: new URLSearchParams(cut >= 0 ? path.slice(cut + 1) : ""),
  };
}
function route(pathname: string, pattern: string) {
  return pathname.match(new RegExp("^" + pattern + "$"));
}
function profileFor(userId: string): Profile | undefined {
  const member = demoTeam.people.find((entry) => entry.id === userId);
  if (!member) return undefined;
  return { person: member, work: member.id === person.id ? [workItem] : [], activity: [] };
}
function issuePage(query: URLSearchParams): IssuePage {
  const state = query.get("state");
  const module = query.get("module");
  const name = query.get("name")?.trim().toLowerCase();
  const results =
    (!state || issue.state_id === state) &&
    (!module || issue.module_ids?.includes(module)) &&
    (!name || issue.name.toLowerCase().includes(name))
      ? [issue]
      : [];
  return { results, next_page_results: false, next_cursor: "" };
}
function historyFor(query: URLSearchParams): History {
  const room = demoTeam.rooms[0];
  let messages = replies.filter((entry) => entry.room_id === room.id);
  const before = Number(query.get("before"));
  const around = Number(query.get("around"));
  const needle = query.get("q")?.trim().toLowerCase();
  if (needle) messages = messages.filter((entry) => !entry.deleted && entry.text.toLowerCase().includes(needle));
  if (Number.isSafeInteger(before) && before > 0) messages = messages.filter((entry) => entry.id < before);
  else if (Number.isSafeInteger(around) && around > 0) {
    const index = messages.findIndex((entry) => entry.id === around);
    if (index >= 0) messages = messages.slice(Math.max(0, index - 25), index + 25);
  }
  return { room, messages, more: false };
}

export function demoFixture<T>(path: string): T | undefined {
  const { pathname, query } = split(path);
  const team = "/api/workspaces/" + slug + "/team/";
  const project = "/api/workspaces/" + slug + "/projects/";
  if (route(pathname, team + "feed/")) return feed as T;
  const profile = route(pathname, team + "profile/(" + uuid + ")/");
  if (profile) return profileFor(profile[1]) as T;
  if (route(pathname, team + "qa/needs-testing/"))
    return [{ id: issue.id, project_id: issue.project_id, title: review.name, identifier: "ATL-" + issue.sequence_id }] as T;
  if (route(pathname, team + "qa/"))
    return [{ id: issue.id, project_id: issue.project_id, name: review.name, available: true, pending: 1 }] as T;
  const qa = route(pathname, team + "qa/(" + uuid + ")/");
  if (qa) return (qa[1] === issue.id ? review : undefined) as T;
  const messages = route(pathname, team + "rooms/(" + uuid + ")/messages/");
  if (messages) return (messages[1] === roomId ? historyFor(query) : undefined) as T;
  const root = project + projectId + "/";
  if (route(pathname, root + "cycles/")) return [demoCycle] as T;
  if (route(pathname, root + "archived-cycles/")) return [] as T;
  if (route(pathname, root + "cycles/" + demoCycle.id + "/")) return demoCycle as T;
  if (route(pathname, root + "cycles/" + demoCycle.id + "/cycle-issues/")) return issuePage(query) as T;
  if (route(pathname, root + "pages/")) return (query.get("parent") === demoFolder.id ? [demoPage] : [demoFolder]) as T;
  if (route(pathname, root + "pages/" + demoPage.id + "/")) return demoPage as T;
  if (route(pathname, root + "issues/" + issue.id + "/issue-links/"))
    return [{id: demoPage.id, title: demoPage.name, url: "/projects/" + projectId + "/pages/" + demoPage.id + "/"}] as T;
  const modulesPath = route(pathname, project + "(" + uuid + ")/modules/");
  if (modulesPath) return (modulesPath[1] === projectId ? modules : undefined) as T;
  const statesPath = route(pathname, project + "(" + uuid + ")/states/");
  if (statesPath) return (statesPath[1] === projectId ? states : undefined) as T;
  const issues = route(pathname, project + "(" + uuid + ")/issues/");
  if (issues) return (issues[1] === projectId ? issuePage(query) : undefined) as T;
  const detail = route(pathname, project + "(" + uuid + ")/issues/(" + uuid + ")/");
  if (detail) return (detail[1] === projectId && detail[2] === issue.id ? issue : undefined) as T;
  const comments = route(pathname, project + "(" + uuid + ")/issues/(" + uuid + ")/history/");
  if (comments) return (comments[1] === projectId && comments[2] === issue.id ? [] : undefined) as T;
  const files = route(
    pathname,
    "/api/assets/v2/workspaces/" + slug + "/projects/(" + uuid + ")/issues/(" + uuid + ")/attachments/"
  );
  if (files) return (files[1] === projectId && files[2] === issue.id ? [] : undefined) as T;
  const browse = route(pathname, "/api/workspaces/" + slug + "/work-items/([^/]+)/");
  if (browse) return (browse[1].toUpperCase() === workItem.identifier ? issue : undefined) as T;
  return undefined;
}
