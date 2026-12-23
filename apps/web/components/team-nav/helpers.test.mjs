/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  defaultSections,
  directoryRooms,
  visibleSections,
  mergeSectionOrder,
  hiddenSidebarRooms,
  moveRow,
  sidebarRows,
  sidebarReorder,
  sidebarSectionUnread,
  outstandingRequests,
  peopleHref,
  peopleProjectHref,
  requestAnswerHref,
  roomLabel,
  sortRooms,
  teamEventsUrl,
  teamIndexKey,
} from "./helpers.ts";

test("single-workspace ordering preserves the hidden group slot and existing preferences", () => {
  const current = ["projects", "groups", "navigation", "people", "favorites"];
  assert.deepEqual(visibleSections(current, true), ["projects", "navigation", "people", "favorites"]);
  const desired = ["people", "projects", "favorites", "navigation"];
  assert.deepEqual(mergeSectionOrder(current, desired), ["people", "groups", "projects", "favorites", "navigation"]);
  assert.deepEqual(visibleSections(current, false), current);
  assert.deepEqual(mergeSectionOrder(current, defaultSections), defaultSections);
});

test("View all keeps hidden groups retrievable and separates them from direct conversations", () => {
  const dm = { id: "dm", kind: "direct" };
  const group = { id: "g", kind: "group" };
  const project = { id: "p", kind: "project" };
  const threads = [dm, group, project];
  const hidden = new Set(["g"]);
  assert.deepEqual(directoryRooms(threads, hidden, "All", true), [dm, project]);
  assert.deepEqual(directoryRooms(threads, hidden, "Groups", true), [project]);
  assert.deepEqual(directoryRooms(threads, hidden, "Hidden", true), [group]);
  assert.deepEqual(directoryRooms(threads, new Set(), "Groups", true), [group, project]);
  assert.deepEqual(directoryRooms(threads, hidden, "All", false), threads);
});

const rooms = [
  {
    id: "g1",
    name: "Design",
    kind: "group",
    project_id: null,
    issue_id: null,
    members: ["a"],
    pinned: false,
    muted: false,
    unread: 2,
    updated_at: "2026-12-20T10:00:00Z",
    preview: "",
    working: [],
    typing: [],
  },
  {
    id: "d1",
    name: "Direct",
    kind: "direct",
    project_id: null,
    issue_id: null,
    members: ["me", "u2"],
    pinned: true,
    muted: false,
    unread: 1,
    updated_at: "2026-12-19T10:00:00Z",
    preview: "",
    working: [],
    typing: [],
  },
  {
    id: "p1",
    name: "Alpha",
    kind: "project",
    project_id: "proj",
    issue_id: null,
    members: ["me"],
    pinned: true,
    muted: false,
    unread: 4,
    updated_at: "2026-12-18T10:00:00Z",
    preview: "",
    working: [],
    typing: [],
  },
];

test("index SWR key matches the team contract", () => {
  assert.equal(teamIndexKey("acme"), "/api/workspaces/acme/team/index/");
});

test("people paths keep trailing slashes and message query", () => {
  assert.equal(peopleHref("acme"), "/acme/people/");
  assert.equal(peopleHref("acme", "room-1"), "/acme/people/room-1/");
  assert.equal(peopleHref("acme", "room-1", 42), "/acme/people/room-1/?message=42");
  assert.equal(peopleProjectHref("acme", "proj"), "/acme/people/?project=proj");
});

test("pinned rooms sort ahead of newer unpinned rooms", () => {
  assert.deepEqual(
    sortRooms(rooms).map((room) => room.id),
    ["d1", "p1", "g1"]
  );
});

test("hidden sidebar rooms stay out of rows while visible order is preserved", () => {
  const sample = {
    me: "me",
    people: [],
    sidebar: { hidden: ["g1"], groups: ["p1", "g1"], people: [], pins: [] },
    rooms,
  };
  assert.deepEqual(
    sidebarRows(sample, "groups").map((row) => row.room?.id ?? row.id),
    ["p1"]
  );
  assert.equal(sidebarSectionUnread(sample, "groups"), 4);
  const withHiddenUnread = {
    ...sample,
    rooms: rooms.map((room) => (room.id === "g1" ? { ...room, unread: 9 } : room)),
  };
  assert.equal(sidebarSectionUnread(withHiddenUnread, "groups"), 4);
  assert.deepEqual([...hiddenSidebarRooms(sample.sidebar)], ["g1"]);
});

test("single-workspace People shows pinned group conversations without changing Groups directory filtering", () => {
  const index = {
    me: "me",
    people: [],
    sidebar: { hidden: [], groups: [], people: [], pins: [] },
    rooms: [
      { ...rooms[0], id: "group-pinned", pinned: true },
      { ...rooms[0], id: "group-unpinned", pinned: false },
    ],
  };
  assert.deepEqual(
    sidebarRows(index, "people", true).map((row) => row.id),
    ["group-pinned"]
  );
  assert.deepEqual(sidebarRows(index, "people", false), []);
  assert.deepEqual(
    directoryRooms(index.rooms, new Set(), "Groups", true).map((room) => room.id),
    ["group-pinned", "group-unpinned"]
  );
});

test("single-workspace pins preserve independent group and person order without filling empty slots", () => {
  const index = {
    me: "me",
    people: Array.from({ length: 8 }, (_, i) => ({ id: "person" + i, name: "Person " + i, automated: false })),
    sidebar: {
      hidden: ["hidden"],
      groups: ["b", "hidden", "a"],
      people: ["person7", "person6"],
      pins: ["person6"],
    },
    rooms: ["a", "b", "hidden"].map((id) => ({ kind: "group", members: [], name: id, id, pinned: true })),
  };
  const rows = sidebarRows(index, "people", true);
  assert.deepEqual(
    rows.map((row) => row.id),
    ["b", "a", "person6"]
  );
  const reordered = sidebarReorder(moveRow(rows, 1, 0), index.sidebar, "people", true);
  assert.deepEqual(reordered, {
    groups: ["a", "b", "hidden"],
    people: ["person6", "person7"],
  });
  assert.deepEqual(
    sidebarRows({ ...index, sidebar: { ...index.sidebar, ...reordered } }, "people", true).map((row) => row.id),
    ["a", "b", "person6"]
  );
});

test("sidebar splits people and groups and keeps unread rooms", () => {
  assert.deepEqual(
    sidebarRows({ rooms, me: "me", people: [] }, "people").map((row) => row.room.id),
    ["d1"]
  );
  assert.deepEqual(
    sidebarRows({ rooms, me: "me", people: [] }, "groups").map((room) => room.id),
    ["p1", "g1"]
  );
});

test("personal order keeps pins and unread outside the recent limit and ignores empty project shortcuts", () => {
  const people = Array.from({ length: 10 }, (_, i) => ({ id: "u" + i, name: "User " + i, permissions: "" }));
  const sample = {
    me: "me",
    people,
    sidebar: { pins: ["u9", "u8", "u6", "u5", "u4", "u7"], people: ["u4", "u5", "u9"], groups: [] },
    rooms: [
      { ...rooms[1], kind: "direct", members: ["me", "u0"], pinned: false, unread: 1 },
      { ...rooms[2], has_messages: false, pinned: false, unread: 0 },
      rooms[0],
    ],
  };
  assert.deepEqual(
    sidebarRows(sample, "people").map((row) => row.id),
    ["u4", "u5", "u9", "u6", "u7", "u8", "u0"]
  );
  assert.deepEqual(
    sidebarRows(sample, "groups").map((row) => row.id),
    [rooms[0].id]
  );
  const start = ["a", "b", "c"];
  assert.deepEqual(moveRow(start, 2, 0), ["c", "a", "b"]);
  assert.equal(moveRow(start, 0, -1), start);
});

test("direct room labels use the other person's name", () => {
  assert.equal(roomLabel(rooms[1], [{ id: "u2", name: "Ada" }], "me"), "Ada");
});

test("outstanding requests stay on the recipient and link to the message", () => {
  const requests = [
    {
      id: "r1",
      room_id: "d1",
      message_id: 9,
      author_id: "u2",
      recipient_id: "me",
      text: "Review?",
      created_at: "",
      kind: "review",
      issue_id: "",
    },
    {
      id: "r2",
      room_id: "d1",
      message_id: 10,
      author_id: "me",
      recipient_id: "u2",
      text: "Yours",
      created_at: "",
      kind: "question",
      issue_id: "",
    },
  ];
  const mine = outstandingRequests(requests, "me");
  assert.equal(mine.length, 1);
  assert.equal(requestAnswerHref("acme", mine[0]), "/acme/people/d1/?message=9");
});

test("live events URL uses /live/team/{slug}/events", () => {
  assert.equal(teamEventsUrl("acme", "", "", "https://plane.example"), "https://plane.example/live/team/acme/events");
  assert.equal(
    teamEventsUrl("acme", "https://live.example", "/live", "https://plane.example"),
    "https://live.example/live/team/acme/events"
  );
});


test("People stays empty after unpinning the last contact despite an unread DM and saved sort order", () => {
  const people = Array.from({ length: 8 }, (_, i) => ({ id: "u" + i, name: "Person " + i, permissions: "" }));
  const index = {
    me: "me",
    people,
    sidebar: { pins: [], people: ["u2", "u1"], groups: [], hidden: [] },
    rooms: [{ ...rooms[1], unread: 3 }],
  };
  assert.deepEqual(sidebarRows(index, "people", true).map((row) => row.id), ["u2"]);
  index.rooms[0].pinned = false;
  assert.deepEqual(sidebarRows(index, "people", true), []);
  assert.equal(sidebarSectionUnread(index, "people"), 3);
  assert.equal(directoryRooms(index.rooms, new Set(), "All", true).length, 1);
  index.sidebar.pins = ["u1", "u3", "u4", "u5", "u6", "u7"];
  assert.deepEqual(sidebarRows(index, "people", true).map((row) => row.id), index.sidebar.pins);
});
