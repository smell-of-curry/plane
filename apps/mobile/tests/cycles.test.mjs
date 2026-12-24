/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
  archivedCyclePath,
  archivedCyclesPath,
  cycleAssignBody,
  cycleAssignable,
  cycleChoices,
  cycleIssuePath,
  cycleIssuesPath,
  cyclePath,
  cycleSummary,
  cyclesPath,
  cyclesRoute,
  issueCycleId,
  matchCycles,
  mergeCycles,
  planCycleChange,
  readCycle,
  readCycles,
  readIssuePage,
} from "../lib/cycles.ts";

const project = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const other = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const current = "11111111-1111-4111-8111-111111111111";
const done = "22222222-2222-4222-8222-222222222222";
const archived = "33333333-3333-4333-8333-333333333333";
const issue = "ffffffff-ffff-4fff-8fff-ffffffffffff";
const root = "/api/workspaces/example/projects/" + project + "/";

const activeCycle = {
  id: current,
  name: "Sprint 12",
  status: "CURRENT",
  project_id: project,
  total_issues: 3,
  completed_issues: 1,
};
const completedCycle = {
  id: done,
  name: "Sprint 11",
  status: "completed",
  project_id: project,
  total_issues: 2,
  completed_issues: 2,
};
const archivedCycle = {
  id: archived,
  name: "Sprint 10",
  status: "COMPLETED",
  project_id: project,
  archived_at: "2026-11-01T00:00:00Z",
  total_issues: 0,
};

test("cycle paths follow the app-session schema", () => {
  assert.equal(cyclesPath(root), root + "cycles/");
  assert.equal(archivedCyclesPath(root), root + "archived-cycles/");
  assert.equal(cyclePath(root, current), root + "cycles/" + current + "/");
  assert.equal(archivedCyclePath(root, archived), root + "archived-cycles/" + archived + "/");
  assert.equal(cycleIssuesPath(root, current), root + "cycles/" + current + "/cycle-issues/");
  assert.equal(
    cycleIssuesPath(root, current, "per_page=40&order_by=-updated_at"),
    root + "cycles/" + current + "/cycle-issues/?per_page=40&order_by=-updated_at"
  );
  assert.equal(cycleIssuePath(root, current, issue), root + "cycles/" + current + "/cycle-issues/" + issue + "/");
  assert.deepEqual(cycleAssignBody(issue), { issues: [issue] });
  assert.equal(cyclesRoute(project), "/cycles?project=" + project);
  assert.equal(cyclesRoute(project, current), "/cycles?project=" + project + "&cycle=" + current);
  assert.equal(cyclesRoute("nope", current), "/projects");
});

test("cycle readers keep current project rows and drop mismatched payloads", () => {
  assert.equal(readCycles({ results: [activeCycle] }, project), undefined);
  assert.deepEqual(readCycles([activeCycle, { id: "bad" }, { ...activeCycle, project_id: other }], project), [
    readCycle(activeCycle, project),
  ]);
  assert.equal(readCycle(activeCycle, project, done), undefined);
  assert.equal(readCycle({ ...activeCycle, project_id: other }, project, current), undefined);
  assert.equal(readCycle(activeCycle, project, current)?.name, "Sprint 12");
  assert.equal(readCycle({ ...completedCycle }, project)?.status, "COMPLETED");
});

test("completed and archived cycles stay visible but cannot take new work", () => {
  const merged = mergeCycles(readCycles([activeCycle, completedCycle], project), readCycles([archivedCycle], project));
  assert.equal(merged?.length, 3);
  assert.equal(cycleAssignable(readCycle(activeCycle)), true);
  assert.equal(cycleAssignable(readCycle(completedCycle)), false);
  assert.equal(cycleAssignable(readCycle(archivedCycle)), false);
  assert.equal(cycleSummary(readCycle(activeCycle)), "Active cycle · 1 of 3 complete");
  assert.equal(cycleSummary(readCycle(completedCycle)), "Completed cycle · 2 of 2 complete");
  assert.equal(cycleSummary(readCycle(archivedCycle)), "Archived · No work items");
  assert.deepEqual(
    cycleChoices(merged, done).map((choice) => choice.id),
    ["", current, done]
  );
  assert.deepEqual(
    cycleChoices(merged, archived).map((choice) => choice.id),
    ["", current, archived]
  );
  assert.equal(cycleChoices(merged, archived).at(-1)?.detail, "Archived");
});

test("cycle edits can select or clear, and reject completed or archived destinations", () => {
  const cycles = mergeCycles(readCycles([activeCycle, completedCycle], project), readCycles([archivedCycle], project));
  assert.deepEqual(planCycleChange("", current, cycles), { kind: "set", cycle: current });
  assert.deepEqual(planCycleChange(current, "", cycles), { kind: "clear", cycle: current });
  assert.deepEqual(planCycleChange(done, "", cycles), { kind: "clear", cycle: done });
  assert.deepEqual(planCycleChange(current, current, cycles), { kind: "none" });
  assert.deepEqual(planCycleChange("", done, cycles), { kind: "blocked" });
  assert.deepEqual(planCycleChange("", archived, cycles), { kind: "blocked" });
  assert.deepEqual(planCycleChange("", current, undefined), { kind: "blocked" });
  assert.equal(issueCycleId({ cycle_id: current }), current);
  assert.equal(issueCycleId({ cycle_id: null }), "");
  assert.equal(issueCycleId({}), "");
});

test("cycle issue pages keep matching work items only", () => {
  const page = readIssuePage(
    {
      results: [
        { id: issue, name: "Verify the welcome screen", project_id: project, cycle_id: current, sequence_id: 24 },
        { id: other, name: "Wrong cycle", project_id: project, cycle_id: done },
        { id: "nope", name: "Loose id", project_id: project, cycle_id: current },
      ],
      next_page_results: false,
      next_cursor: "40:1:0",
    },
    project,
    current
  );
  assert.equal(page?.results.length, 1);
  assert.equal(page?.results[0].id, issue);
  assert.equal(page?.next_cursor, "40:1:0");
  assert.equal(readIssuePage({ results: [] }, project, current), undefined);
  assert.equal(readIssuePage([activeCycle], project, current), undefined);
  assert.deepEqual(
    matchCycles(readCycles([activeCycle, completedCycle], project), "sprint 12").map((cycle) => cycle.id),
    [current]
  );
});
