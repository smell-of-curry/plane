/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  activeRoomIdFromPath,
  inQuietHours,
  alertHref,
  buildNotificationItems,
  canClearNotificationCount,
  markRoomReadId,
  notificationBadgeCount,
  notificationItemHref,
  notificationRooms,
  peopleSettingsHref,
  roomUnreadIncreases,
  shouldInAppToast,
  shouldOsNotify,
  snapshotRoomUnread,
} from "./helpers.ts";

const here = dirname(fileURLToPath(import.meta.url));
const read = (name) => readFileSync(join(here, name), "utf8");

const room = (id, overrides = {}) => ({
  id,
  name: id,
  kind: "group",
  project_id: null,
  issue_id: null,
  members: ["me"],
  pinned: false,
  muted: false,
  unread: 1,
  updated_at: "2026-12-20T12:00:00Z",
  preview: "Hi",
  working: [],
  typing: [],
  ...overrides,
});

test("hidden rooms keep alerts while muted and read rooms are skipped", () => {
  const rooms = [
    room("a", { unread: 3 }),
    room("b", { muted: true, unread: 5 }),
    room("c", { unread: 0 }),
    room("d", { unread: 2, pinned: true }),
  ];
  assert.deepEqual(
    notificationRooms(rooms).map((r) => r.id),
    ["d", "a"]
  );
});

test("badge counts rows not summed unread messages", () => {
  const index = {
    me: "me",
    people: [],
    rooms: [room("heavy", { unread: 12 })],
    requests: [
      {
        id: "r1",
        room_id: "other",
        message_id: 1,
        author_id: "u2",
        recipient_id: "me",
        text: "Need review",
        created_at: "",
        kind: "review",
        issue_id: "",
      },
    ],
    alerts: [
      {
        id: "al1",
        project_id: "p1",
        issue_id: "i1",
        kind: "assignment",
        text: "You were assigned: ACME-7 Fix login",
        created_at: "",
      },
    ],
  };
  assert.equal(notificationBadgeCount(index), 3);
  assert.notEqual(notificationBadgeCount(index), 12 + 1 + 1);
});

test("buildNotificationItems lists rooms requests and alerts", () => {
  const index = {
    me: "me",
    people: [{ id: "u2", name: "Ada" }],
    rooms: [room("dm", { kind: "direct", members: ["me", "u2"] })],
    requests: [
      {
        id: "r1",
        room_id: "dm",
        message_id: 9,
        author_id: "u2",
        recipient_id: "me",
        text: "Question?",
        created_at: "",
        kind: "question",
        issue_id: "",
      },
    ],
    alerts: [],
  };
  const items = buildNotificationItems(index);
  assert.equal(items.length, 2);
  assert.equal(items[0].kind, "room");
  assert.equal(items[1].kind, "request");
  index.rooms[0].last_message_id = 9;
  assert.deepEqual(
    buildNotificationItems(index).map((item) => item.kind),
    ["request"]
  );
});

test("destinations use people paths item browse paths and settings query", () => {
  const request = {
    id: "r1",
    room_id: "d1",
    message_id: 9,
    author_id: "u2",
    recipient_id: "me",
    text: "Review?",
    created_at: "",
    kind: "review",
    issue_id: "",
  };
  const alert = {
    id: "a1",
    project_id: "p1",
    issue_id: "i1",
    kind: "mention",
    identifier: "BED-42",
    text: "Mentioned another ticket: BED-53",
    created_at: "",
  };
  assert.equal(notificationItemHref("acme", { kind: "room", id: "room:x", room: room("x") }), "/acme/people/x/");
  assert.equal(
    notificationItemHref("acme", { kind: "request", id: "request:r1", request }),
    "/acme/people/d1/?message=9"
  );
  assert.equal(alertHref("acme", alert), "/acme/browse/BED-42/");
  assert.equal(peopleSettingsHref("acme"), "/acme/people/?settings=1");
});

test("QA alerts open the checklist hash; other kinds and missing identifiers stay put", () => {
  const qa = {
    id: "qa1",
    project_id: "p1",
    issue_id: "i1",
    kind: "qa",
    identifier: "BED-42",
    text: "QA needs your attention",
    created_at: "",
  };
  const assignment = { ...qa, id: "as1", kind: "assignment" };
  const missing = { ...qa, identifier: undefined };
  const stale = { ...qa, identifier: "", project_id: "", issue_id: "" };
  assert.equal(alertHref("acme", qa), "/acme/browse/BED-42/#qa");
  assert.equal(notificationItemHref("acme", { kind: "alert", id: "alert:qa1", alert: qa }), "/acme/browse/BED-42/#qa");
  assert.equal(alertHref("acme", assignment), "/acme/browse/BED-42/");
  assert.equal(alertHref("acme", missing), "/acme/projects/p1/issues/i1/");
  assert.equal(alertHref("acme", stale), "/acme/people/");
});

test("markRoomReadId only accepts positive last_message_id", () => {
  assert.equal(markRoomReadId(room("x", { last_message_id: 42 })), 42);
  assert.equal(markRoomReadId(room("x", { last_message_id: null })), null);
  assert.equal(markRoomReadId(room("x")), null);
});

test("active room is parsed from people path", () => {
  assert.equal(activeRoomIdFromPath("/acme/people/room-1/"), "room-1");
  assert.equal(activeRoomIdFromPath("/acme/people/"), null);
});

test("unread increases skip first snapshot and respect active chat for toasts", () => {
  const roomsA = [room("live", { unread: 1 })];
  const snap = snapshotRoomUnread(roomsA);
  assert.deepEqual(roomUnreadIncreases(null, roomsA), []);
  const roomsB = [room("live", { unread: 3 }), room("away", { unread: 1 })];
  const increases = roomUnreadIncreases(snap, roomsB);
  assert.equal(increases.length, 2);
  assert.equal(shouldInAppToast(increases[0], "live"), false);
  assert.equal(shouldInAppToast(increases[1], "live"), true);
});

test("os notify needs push preference grant and hidden document", () => {
  assert.equal(shouldOsNotify(true, "granted", true), true);
  assert.equal(shouldOsNotify(true, "granted", false), false);
  assert.equal(shouldOsNotify(false, "granted", true), false);
  assert.equal(shouldOsNotify(true, "denied", true), false);
});

test("quiet hours use the profile timezone and wrap past midnight", () => {
  const preferences = { quiet_start: "22:00", quiet_end: "07:00" };
  const at = new Date("2026-12-21T11:00:00Z");
  assert.equal(inQuietHours(preferences, "America/New_York", at), true);
  assert.equal(inQuietHours(preferences, "UTC", at), false);
  assert.equal(inQuietHours(preferences, "America/New_York", new Date("2026-12-21T12:00:00Z")), false);
  assert.equal(inQuietHours({ quiet_start: "09:00", quiet_end: "12:00" }, "UTC", at), true);
});

test("clear count is offered only while the current index still has badge rows", () => {
  const empty = { me: "me", people: [], rooms: [room("read", { unread: 0 })], requests: [], alerts: [] };
  const unread = {
    me: "me",
    people: [],
    rooms: [room("live", { unread: 4 })],
    requests: [],
    alerts: [],
  };
  assert.equal(canClearNotificationCount(empty), false);
  assert.equal(canClearNotificationCount(unread), true);
  unread.rooms[0].unread = 0;
  assert.equal(canClearNotificationCount(unread), false);
});

test("bell clear count posts current-user mark-all-read and reloads the team index", () => {
  const bell = read("notifications.tsx");
  const api = read("api.ts");
  assert.match(bell, /canClearNotificationCount/);
  assert.match(bell, /markAllNotificationsRead\(workspaceSlug\)/);
  assert.match(bell, /mutate\(teamIndexKey\(workspaceSlug\)\)/);
  assert.match(bell, /t\("notification\.options\.mark_all_as_read"\)/);
  assert.match(bell, /something_went_wrong_please_try_again/);
  assert.match(api, /\/api\/workspaces\/\$\{workspaceSlug\}\/team\/notifications\/read\//);
});

test("read requests stay actionable without keeping a badge", () => {
  const index = { me: "me", rooms: [], alerts: [], requests: [{ id: "r", recipient_id: "me", read: true }] };
  assert.equal(buildNotificationItems(index).length, 1);
  assert.equal(notificationBadgeCount(index), 0);
});
