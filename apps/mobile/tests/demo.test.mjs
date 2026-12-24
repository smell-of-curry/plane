/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { demoFixture, demoTeam, isDemoMode, setDemoMode } from "../lib/demo.ts";

const slug = "example";
const root = "/api/workspaces/" + slug + "/";
const team = root + "team/";
const project = demoTeam.projects[0].id;
const room = demoTeam.rooms[0].id;
const me = demoTeam.me;
const peer = demoTeam.people[1].id;
const issueId = "ffffffff-ffff-4fff-8fff-ffffffffffff";
const started = "55555555-5555-4555-8555-555555555555";
const backlog = "44444444-4444-4444-8444-444444444444";
const moduleId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const projectRoot = root + "projects/" + project + "/";
const itemRoot = projectRoot + "issues/" + issueId + "/";

test("review demo fixtures are local synthetic data for each showcase path", () => {
  assert.ok(demoTeam.people.every((person) => person.id.startsWith("a") || person.id.startsWith("b")));
  assert.equal(demoTeam.projects[0].name, "Atlas Mobile");
  assert.equal(demoFixture(team + "feed/").posts.length, 1);
  assert.equal(demoFixture(projectRoot + "states/").length, 3);
  assert.equal(demoFixture(projectRoot + "modules/")[0].name, "Mobile review");
  assert.equal(demoFixture(team + "qa/needs-testing/")[0].id, issueId);
  assert.equal(demoFixture(team + "qa/")[0].pending, 1);
  assert.equal(demoFixture(team + "qa/")[0].id, issueId);
  assert.equal(demoFixture(team + "qa/")[0].name, "Welcome screen");
  assert.equal(demoFixture(team + "qa/" + issueId + "/").build.checks[0].platform, "Mobile");
});

test("demo fixtures follow real mobile GET path shapes", () => {
  const assigned = demoFixture(team + "profile/" + me + "/");
  assert.equal(assigned.person.name, "Alex Morgan");
  assert.equal(assigned.work[0].identifier, "ATL-24");
  assert.equal(assigned.work[0].state, "In Progress");
  assert.equal(assigned.work[0].id, issueId);
  assert.equal(demoFixture(team + "profile/" + peer + "/").person.name, "Sam Rivera");
  assert.equal(demoFixture(team + "profile/" + peer + "/").work.length, 0);

  const board = demoFixture(
    projectRoot + "issues/?per_page=40&order_by=-updated_at&state=" + started + "&module=" + moduleId
  );
  assert.equal(board.results.length, 1);
  assert.equal(board.results[0].name, "Verify the welcome screen");
  assert.equal(board.results[0].sequence_id, 24);
  assert.equal(board.next_page_results, false);
  assert.equal(demoFixture(projectRoot + "issues/?per_page=40&state=" + backlog).results.length, 0);

  const detail = demoFixture(itemRoot);
  assert.equal(detail.id, issueId);
  assert.equal(detail.name, "Verify the welcome screen");
  assert.equal(detail.state_id, started);
  assert.equal(detail.results, undefined);
  assert.deepEqual(demoFixture(itemRoot + "history/?activity_type=issue-comment"), []);
  assert.deepEqual(
    demoFixture("/api/assets/v2/workspaces/" + slug + "/projects/" + project + "/issues/" + issueId + "/attachments/"),
    []
  );
  assert.equal(demoFixture(team + "qa/" + issueId + "/").build.checks[0].action, "Open the app while signed out");
  assert.equal(demoFixture(team + "qa/" + issueId + "/?build=22222222-2222-4222-8222-222222222222").enabled, true);
  assert.equal(demoFixture(root + "work-items/ATL-24/").id, issueId);

  const chat = demoFixture(team + "rooms/" + room + "/messages/?");
  assert.equal(chat.room.id, room);
  assert.equal(chat.messages[0].text, "The latest build is ready for review.");
  assert.equal(chat.more, false);
  assert.equal(demoFixture(team + "rooms/" + room + "/messages/?q=build").messages.length, 1);
});

test("demo fixtures reject loose or unknown paths instead of guessing", () => {
  assert.equal(demoFixture("/team/feed/"), undefined);
  assert.equal(demoFixture("/project/states/"), undefined);
  assert.equal(demoFixture("/project/modules/"), undefined);
  assert.equal(demoFixture("/team/qa/"), undefined);
  assert.equal(demoFixture(projectRoot + "issues/" + issueId + "/comments/"), undefined);
  assert.equal(demoFixture(team + "profile/"), undefined);
  assert.equal(demoFixture(team + "rooms/" + room + "/"), undefined);
  assert.equal(
    demoFixture("/api/workspaces/" + slug + "/projects/00000000-0000-4000-8000-000000000000/modules/"),
    undefined
  );
});

test("demo network guard has an explicit off state", () => {
  setDemoMode(true);
  assert.equal(isDemoMode(), true);
  setDemoMode(false);
  assert.equal(isDemoMode(), false);
});

test("project notes, linked page and cycle are accessible in the offline demo", () => {
  const [folder] = demoFixture(projectRoot + "pages/");
  const [page] = demoFixture(projectRoot + "pages/?parent=" + folder.id);
  assert.equal(page.parent, folder.id);
  assert.match(demoFixture(projectRoot + "pages/" + page.id + "/").description_html, /What to test/);
  assert.ok(demoFixture(itemRoot + "issue-links/")[0].url.endsWith("/pages/" + page.id + "/"));
  const [cycle] = demoFixture(projectRoot + "cycles/");
  assert.equal(demoFixture(itemRoot).cycle_id,cycle.id);
  assert.equal(demoFixture(projectRoot + "cycles/" + cycle.id + "/cycle-issues/").results[0].id,issueId);
});
