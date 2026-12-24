/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  beginSend,
  finishSend,
  hasDraft,
  browseRoute,
  checkAction,
  canAddContext,
  contextReady,
  latestContext,
  latestResult,
  recordNote,
  reviewProgress,
  latestAnswer,
  compareRooms,
  peopleEntries,
  description,
  externalRoute,
  foregroundChange,
  issueRoute,
  itemTitle,
  lineEvent,
  localUrl,
  mentions,
  chronologicalMessages,
  keyboardOverlap,
  latestOffset,
  nearLatest,
  moduleSummary,
  parseWorkItemRef,
  plainText,
  pushRoute,
  quiet,
  roomRoute,
  validHour,
  visibleName,
} from "../lib/logic.ts";

const deploy = { slug: "team", origin: "https://plane.example.com" };
const project = "beefee00-a72f-4bdd-a4e1-1234c0de2012";
const issue = "11111111-2222-3333-4444-555555555555";
const me = "98887777-2222-3333-4444-555555555555";
const room = "20000000-2222-3333-4444-555555555555";
const direct = {
  id: room,
  members: [me, issue],
  updated_at: "2026-01-01",
  pinned: false,
  kind: "direct",
  unread: 2,
  muted: false,
};
const people = [
  { id: me, name: "Pat", timezone: "UTC" },
  { id: issue, name: "Dee Lin" },
];
const first = { me, rooms: [direct], people, preferences: { push: true, quiet_start: "", quiet_end: "" } };
const route = (url) => externalRoute(url, deploy, "plane-workspace");

test("web chat links land at the exact message", () => {
  assert.equal(route(deploy.origin + "/team/people/" + room + "/?message=25"), roomRoute(room, 25));
  assert.equal(route("plane-workspace://team/people/" + room + "?message=24"), roomRoute(room, 24));
});
test("short pinned-host links omit the workspace slug", () => {
  assert.equal(route(deploy.origin + "/people/" + room + "?message=9"), roomRoute(room, 9));
  assert.equal(route(deploy.origin + "/projects/" + project + "/issues/" + issue), issueRoute(project, issue));
  assert.equal(route(deploy.origin + "/projects/" + project), "/project?project=" + project);
  assert.equal(route(deploy.origin + "/people?user=" + me), "/profile?user=" + me);
});
test("projects open Modules but explicit board, module and item links retain their destination", () => {
  for (const root of ["/team/projects/", "/projects/"]) {
    const base = root + project;
    assert.equal(route(base + "/modules/"), "/project?project=" + project);
    assert.equal(route(base + "/issues/"), "/board?project=" + project);
    assert.equal(route(base + "/modules/" + issue + "/"), "/board?project=" + project + "&module=" + issue);
    assert.equal(route(base + "/modules/not-an-id"), "/project?project=" + project);
    assert.equal(route(base + "/issues/" + issue), issueRoute(project, issue));
  }
});
test("module rows use the complete project counts without loading the board", () => {
  assert.equal(
    moduleSummary({ status: "in-progress", total_issues: 90, completed_issues: 7 }),
    "In progress · 7 of 90 complete"
  );
  assert.equal(moduleSummary({ status: "planned", total_issues: 0 }), "Planned · No work items");
  assert.equal(moduleSummary({ status: "planned", total_issues: 1 }), "Planned · 1 work item");
  assert.equal(moduleSummary({ status: "backlog" }), "Backlog");
});
test("custom scheme links still require the configured workspace slug", () => {
  assert.equal(route("plane-workspace://people/" + room), "/");
});
test("work item alert and universal link share the same route", () => {
  const target = issueRoute(project, issue);
  assert.equal(route("/team/projects/" + project + "/issues/" + issue + "/"), target);
  assert.equal(pushRoute({ slug: "team", project_id: project, issue_id: issue }, "team"), target);
});
test("browse links open the resolver screen for configured and short paths", () => {
  const target = browseRoute("ABC-7");
  assert.equal(parseWorkItemRef("ABC-7/"), "ABC-7");
  assert.equal(route(deploy.origin + "/team/browse/ABC-7/"), target);
  assert.equal(route(deploy.origin + "/browse/ABC-7/"), target);
  assert.equal(route("plane-workspace://team/browse/ABC-7"), target);
  for (const path of [
    deploy.origin + "/other/browse/ABC-7/",
    deploy.origin + "/browse/ABC/",
    deploy.origin + "/browse/ABC-7-extra/",
    "plane-workspace://other/browse/ABC-7",
  ])
    assert.equal(route(path), "/");
});
test("QA links go straight to the checklist without encoding a decision", () => {
  const reviewTarget = "/review?project=" + project + "&issue=" + issue;
  const notice = { slug: "team", project_id: project, issue_id: issue, kind: "qa" };
  assert.equal(pushRoute(notice, "team"), reviewTarget);
  assert.equal(pushRoute(notice, "other"), null);
  assert.equal(pushRoute({ ...notice, issue_id: "bad" }, "team"), null);
  assert.equal(pushRoute({ ...notice, kind: "assignment" }, "team"), issueRoute(project, issue));
  assert.equal(route("/team/projects/" + project + "/issues/" + issue + "/#qa"), reviewTarget);
  for (const path of ["/team/browse/ABC-7/", "/browse/ABC-7/"]) {
    assert.equal(route(path + "#qa"), "/browse?item=ABC-7&view=qa");
    assert.equal(route(path + "?action=approve#qa"), "/browse?item=ABC-7&view=qa");
    assert.equal(route(path + "#other"), "/browse?item=ABC-7");
  }
  assert.equal(route("/other/browse/ABC-7/#qa"), "/");
  assert.equal(issueRoute("bad", issue, true), "/projects");
});
test("other workspaces and embedded credentials cannot redirect", () => {
  for (const path of [
    "https://other.example.com/team/people/" + room,
    "https://x@plane.example.com/team/people/" + room,
    "/finance/people/" + room,
    "plane-workspace://other/people/" + room,
    "intent://team/people/" + room,
    "https://plane.example.com.attacker.example/team/people/" + room,
  ])
    assert.equal(route(path), "/");
  assert.equal(pushRoute({ slug: "other", room_id: room }, "team"), null);
});
test("nonpositive, fractional, malformed and unsafe messages do not become read cursors", () => {
  for (const value of [-1, 0, "not-a-number", 1.2, Number.MAX_SAFE_INTEGER + 1])
    assert.equal(roomRoute(room, value), roomRoute(room));
  assert.equal(roomRoute("invalid", 5), "/people");
});
test("only the configured origin may receive authenticated media requests", () => {
  assert.equal(localUrl("/api/files/icon.png", deploy.origin), deploy.origin + "/api/files/icon.png");
  for (const value of ["//other.example.com", "javascript:alert(1)", "file:///etc", null])
    assert.equal(localUrl(value, deploy.origin), null);
});
test("room ordering keeps pins, then non-muted unread, then recency", () => {
  const older = { ...direct, updated_at: "2025-02-02" };
  const pin = { ...older, pinned: true, unread: 0 };
  const muted = { ...direct, muted: true };
  assert.deepEqual([muted, older, pin].toSorted(compareRooms), [pin, older, muted]);
  assert.equal(visibleName(direct, first), "Dee Lin");
});
test("mention matching handles spaces and punctuation without tagging similar names", () => {
  assert.deepEqual(mentions("Thanks @Dee Lin! @Pat?", people), [me, issue]);
  assert.deepEqual(mentions("no@pat.io, @Patricia or @Dee", people), []);
});
test("chat reads downwards and keeps the new copy when history pages overlap", () => {
  const latest = { id: 42, text: "edited" };
  assert.deepEqual(
    chronologicalMessages([{ messages: [{ id: 41 }, latest] }, { messages: [{ id: 40 }, { id: 42, text: "old" }] }]),
    [{ id: 40 }, { id: 41 }, latest]
  );
});
test("chat clears the Android keyboard only by the amount still covered", () => {
  // Observed on Android 9 at 2x. The keyboard begins at 578px, the stable
  // navigation bar at 1104px and the edge-to-edge window ends at 1200px.
  assert.equal(keyboardOverlap(1200 / 2, 578 / 2), 311);
  assert.equal(keyboardOverlap(1104 / 2, 578 / 2), 263);
  assert.equal(keyboardOverlap(289, 289), 0);
  assert.equal(keyboardOverlap(250, 289), 0);
  assert.equal(keyboardOverlap(600, 0), 0);
});
test("chat follows measured content through first layout, keyboard changes and growing rows", () => {
  assert.equal(latestOffset(0, 650), null);
  assert.equal(latestOffset(1900, 0), null);
  assert.equal(latestOffset(310, 650), 0);
  assert.equal(latestOffset(1900, 650), 1250);
  assert.equal(latestOffset(1900, 341), 1559);
  assert.equal(latestOffset(2110, 341), 1769);
});
test("only readers near the newest message follow the moving end of a chat", () => {
  assert.equal(nearLatest(310, 640, 0), true);
  assert.equal(nearLatest(1900, 600, 1280), true);
  assert.equal(nearLatest(1900, 600, 950), false);
  assert.equal(nearLatest(1900, 600, 0), false);
});
test("slow sends keep the next message separate and original replies stay retryable", () => {
  const original = { client_id: "a", text: "One", files: [{ uri: "file://image" }], parent_id: 3, mentions: [] };
  const blank = { client_id: "b", text: "", files: [], mentions: [] };
  const started = beginSend(original, blank);
  assert.deepEqual(started.unsent, original);
  assert.equal(hasDraft(started), false);
  assert.deepEqual(finishSend(started, true), blank);
  assert.deepEqual(finishSend(started, false), original);
  const edited = { ...started, text: "Two" };
  assert.deepEqual(finishSend(edited, true), { ...blank, text: "Two" });
  const failed = finishSend(edited, false);
  assert.deepEqual(failed, edited);
  const restored = JSON.parse(JSON.stringify(failed));
  const retried = beginSend(restored, { ...blank, client_id: "c" });
  assert.deepEqual(retried.unsent, original);
  assert.deepEqual(finishSend(retried, true), { ...blank, text: "Two" });
});
test("offline drafts and plain work item text do not introduce HTML", () => {
  const original = "One <two> & three\nFour";
  assert.equal(plainText(description(original)), original);
  assert.equal(
    itemTitle({ module_ids: [project], name: "Review" }, [{ id: project, name: "Transport" }]),
    "Transport · Review"
  );
});
test("the most recent lead decision stays on the selected preview", () => {
  const prior = { action: "clarify", actor: "Lead", at: "prior", details: { answer: "Use the prior sign." } };
  const latest = { ...prior, at: "last", details: { answer: "  Check the north sign.  " } };
  const noise = { ...latest, action: "prepared", details: { answer: "Ignored" } };
  assert.equal(latestAnswer(undefined), null);
  assert.equal(latestAnswer([noise]), null);
  assert.equal(latestAnswer([{ ...latest, details: { answer: 4 } }, prior]), null);
  assert.deepEqual(latestAnswer([noise, latest, prior]), {
    actor: "Lead",
    at: "last",
    answer: "Check the north sign.",
  });
});

test("an open lead question keeps a current claim but holds new ones", () => {
  for (const status of ["untested", "partial", "retest", "blocked"]) {
    assert.equal(checkAction({ status }, me, true, true, "Which sign?"), null);
    assert.equal(checkAction({ status }, me, true, true, ""), "claim");
  }
  assert.equal(checkAction({ status: "claimed", tester_id: me }, me, true, true, "Which sign?"), "result");
});

test("only eligible testers can claim a live check", () => {
  for (const status of ["untested", "partial", "retest", "blocked"])
    assert.equal(checkAction({ status }, me, true, true), "claim");
  for (const status of ["passed", "exception", "failed"]) assert.equal(checkAction({ status }, me, true, true), null);
  assert.equal(checkAction({ status: "claimed", tester_id: issue }, me, true, true), null);
  assert.equal(checkAction({ status: "claimed", tester_id: me }, me, true, true), "result");
  assert.equal(checkAction({ status: "untested" }, me, false, true), null);
  assert.equal(checkAction({ status: "untested" }, me, true, false), null);
});
test("a split server event refreshes only after receiving the complete frame", () => {
  const fragment = lineEvent("event: message\r\ndata: team:re");
  assert.equal(fragment.refresh, false);
  const second = lineEvent(fragment.rest + "fresh\r\n\r\n: ping\r\n\r\n");
  assert.equal(second.refresh, true);
  assert.equal(second.rest, "");
  assert.equal(lineEvent(": heartbeat\n\n").refresh, false);
});
test("quiet hours mirror the server around midnight and boundaries", () => {
  assert.ok(validHour("23:59") && !validHour("24:00") && !validHour("12:65"));
  assert.equal(quiet("22:00", "22:00", "06:30"), true);
  assert.equal(quiet("06:30", "22:00", "06:30"), false);
  assert.equal(quiet("04:30", "22:00", "06:30"), true);
  assert.equal(quiet("09:30", "09:00", "10:00"), true);
  assert.equal(quiet("09:30", "09:00", "09:00"), false);
});
test("foreground sync respects conversation visibility, muting, settings, account and quiet time", () => {
  const next = { ...first, rooms: [{ ...direct, unread: 3 }] };
  assert.equal(foregroundChange(first, next), roomRoute(room));
  assert.equal(foregroundChange(first, next, room), null);
  assert.equal(foregroundChange(first, { ...next, me: issue }), null);
  assert.equal(foregroundChange(first, { ...next, rooms: [{ ...direct, unread: 3, muted: true }] }), null);
  assert.equal(foregroundChange(first, { ...next, preferences: { push: false } }), null);
  const quietNow = { ...next, preferences: { push: true, quiet_start: "22:00", quiet_end: "07:00" } };
  assert.equal(foregroundChange(first, quietNow, undefined, new Date("2026-04-23T01:00:00Z")), null);
  assert.equal(foregroundChange(first, { ...first, alerts: [{ id: issue }] }), "/work");
  assert.equal(foregroundChange(next, next), null);
});
test("saved pins precede recent conversations, including a contact without a room", () => {
  const other = { id: "ash", name: "Ash", skills: "modeling" };
  const active = { ...direct, preview: "Hi", pinned: true };
  const team = {
    ...first,
    people: [...people, other],
    rooms: [active],
    projects: [],
    sidebar: { people: [other.id, issue], pins: [other.id] },
  };
  const rows = peopleEntries(team, "", "all");
  assert.equal(rows[0].title, "Pinned");
  assert.equal(rows[1].person.id, other.id);
  assert.equal(rows[1].room, undefined);
  assert.equal(rows[1].pinned, true);
  assert.equal(rows[2].room.id, room);
  assert.equal(rows.filter((r) => r.person?.id === issue).length, 0);
  assert.equal(peopleEntries(team, "", "directory").find((r) => r.person?.id === issue).pinned, true);
  assert.equal(peopleEntries(team, "modeling", "all")[1].person.id, "ash");
  assert.equal(
    peopleEntries(team, "", "chats").some((r) => r.kind === "person"),
    false
  );
  assert.deepEqual(team.rooms, [active]);
});
test("explicit room order beats recency, unused project shortcuts only appear in search", () => {
  const group = {
    ...direct,
    kind: "group",
    name: "Design",
    id: "design",
    preview: "",
    unread: 0,
    updated_at: "2025-01-02",
  };
  const activeProject = { id: "active", name: "Server Updates", identifier: "ADDON" };
  const empty = {
    ...group,
    kind: "project",
    project_id: activeProject.id,
    id: "empty",
    name: activeProject.name,
    has_messages: false,
  };
  const team = {
    ...first,
    projects: [activeProject],
    rooms: [{ ...direct, preview: "" }, group, empty],
    sidebar: { groups: ["design"] },
  };
  assert.deepEqual(
    peopleEntries(team, "", "all")
      .filter((r) => r.room)
      .map((r) => r.room.id),
    ["design", room]
  );
  assert.equal(peopleEntries(team, "ADDON", "all")[1].project.id, "active");
  assert.equal(peopleEntries(team, "Design", "all").filter((r) => r.room).length, 1);
  empty.pinned = true;
  assert.equal(peopleEntries(team, "Server", "all").filter((r) => r.kind === "project").length, 0);
  assert.equal(peopleEntries(team, "Server", "all")[1].room.id, "empty");
  assert.equal(peopleEntries(team, "missing", "all").length, 0);
});

test("partial coverage stays claimable and never counts as a pass", () => {
  const build = {
    available: true,
    checks: [
      { status: "partial", platform: "PC" },
      { status: "passed", platform: "Any" },
    ],
  };
  const result = reviewProgress(build, me, true);
  assert.equal(result.passed, 1);
  assert.equal(result.complete, false);
  assert.equal(result.canApprove, false);
  assert.equal(result.canStart, true);
  assert.equal(checkAction({ status: "partial" }, me, true, true), "claim");
});
test("latest result ignores later context and keeps actor device version notes", () => {
  const decision = {
    action: "failed",
    actor: "Sam",
    at: "today",
    details: { actual: "Door stuck", device: "PC", client_version: "1.21.0" },
  };
  const context = { action: "context", actor: "Pat", at: "later", details: { actual: "Clip attached" } };
  const records = [context, { action: "claim" }, decision, { action: "partial", details: { device: "Mobile" } }];
  assert.equal(latestResult(records), decision);
  const carried = { action: "carried", details: { source_at: "yesterday" } };
  assert.equal(latestResult([context, carried]), carried);
  assert.equal(latestResult([context, { action: "claim" }]), null);
  assert.equal(latestContext(records), context);
  assert.equal(recordNote(decision.details, "device"), "PC");
  assert.equal(recordNote(decision.details, "client_version"), "1.21.0");
  assert.equal(recordNote(decision.details, "actual"), "Door stuck");
});
test("add context stays open on a claimed check and needs a note or evidence", () => {
  assert.equal(canAddContext(true, true, true), true);
  assert.equal(canAddContext(false, true, true), false);
  assert.equal(canAddContext(true, false, true), false);
  assert.equal(canAddContext(true, true, false), false);
  assert.equal(checkAction({ status: "claimed", tester_id: issue }, me, true, true), null);
  assert.equal(contextReady("  saw a flicker  "), true);
  assert.equal(contextReady("", { name: "clip.mp4" }), true);
  assert.equal(contextReady("   "), false);
});
test("a preview shows personal checks during a hold without letting anyone start a new one", () => {
  const build = {
    available: true,
    questions: "Which level?",
    checks: [
      { status: "claimed", platform: "PC", tester_id: me },
      { status: "untested", platform: "Mobile" },
      { status: "passed", platform: "Any" },
    ],
  };
  const result = reviewProgress(build, me, true);
  assert.ok(result.mine);
  assert.ok(!result.canStart);
  assert.equal(result.passed, 1);
  assert.deepEqual(result.devices, ["PC", "Mobile"]);
  assert.ok(reviewProgress({ ...build, questions: "" }, me, true).canStart);
  assert.ok(!reviewProgress({ ...build, questions: "" }, me, false).canStart);
  assert.ok(!reviewProgress({ ...build, questions: "", superseded_at: "today" }, me, true).canStart);
});
test("only the current finished preview can be approved with the resource pack check passing", () => {
  const build = {
    available: true,
    checks: [
      { status: "passed", platform: "PC" },
      { status: "exception", platform: "PC" },
    ],
  };
  const result = reviewProgress(build, me, true);
  assert.equal(result.passed, 1);
  assert.equal(result.exceptions, 1);
  assert.ok(result.canApprove);
  for (const change of [
    { questions: "Which level?" },
    { approved_at: "today" },
    { available: false },
    { checks: [] },
    { prs: [{ role: "res", ci: "failure" }] },
  ])
    assert.ok(!reviewProgress({ ...build, ...change }, me, true).canApprove);
});
