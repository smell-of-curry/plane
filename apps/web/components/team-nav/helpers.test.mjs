/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  outstandingRequests,
  peopleHref,
  peopleProjectHref,
  requestAnswerHref,
  roomLabel,
  sidebarRooms,
  sortRooms,
  teamEventsUrl,
  teamIndexKey,
} from "./helpers.ts";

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

test("sidebar splits people and groups and keeps unread rooms", () => {
  assert.deepEqual(
    sidebarRooms(rooms, "people").map((room) => room.id),
    ["d1"]
  );
  assert.deepEqual(
    sidebarRooms(rooms, "groups").map((room) => room.id),
    ["p1", "g1"]
  );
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
