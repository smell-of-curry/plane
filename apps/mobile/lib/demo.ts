/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import type { Check, Feed, History, IssuePage, Module, Profile, Review, State, Team } from "./contracts";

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
const issue = {
  id: "ffffffff-ffff-4fff-8fff-ffffffffffff",
  project_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  sequence_id: 24,
  name: "Verify the welcome screen",
  description_html: "<p>Check the sample welcome flow on iPhone.</p>",
  state_id: "55555555-5555-4555-8555-555555555555",
  module_ids: ["eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"],
  assignee_ids: [person.id],
  priority: "medium",
  updated_at: "2026-12-22T12:00:00Z",
};
const checks: Check[] = [
  {
    id: "11111111-1111-4111-8111-111111111111",
    action: "Open the app while signed out",
    expected: "The welcome screen appears and Try a demo opens the sample workspace.",
    setup: "Fresh app launch",
    platform: "iOS",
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
  name: "iOS demo path",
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
const profile: Profile = { person, work: [issue], activity: [] };

export function demoFixture<T>(path: string): T | undefined {
  if (path.endsWith("feed/")) return feed as T;
  if (path.includes("profile/")) return profile as T;
  if (path.endsWith("qa/"))
    return [{ id: issue.id, project_id: issue.project_id, name: review.name, available: true, pending: 1 }] as T;
  if (path.includes("qa/") && path.endsWith("/")) return review as T;
  if (path.endsWith("modules/")) return modules as T;
  if (path.endsWith("states/")) return states as T;
  if (path.includes("issues/"))
    return { results: [issue], next_page_results: false, next_cursor: "" } as IssuePage as T;
  if (path.includes("messages/")) return { room: demoTeam.rooms[0], messages: replies, more: false } as History as T;
  return undefined;
}
