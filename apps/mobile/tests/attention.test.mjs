/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { reviewHint, reviewSections, unreadWork } from "../lib/attention.ts";

test("marking a request read clears the badge without hiding the outstanding request", () => {
  const team = { requests: [{ id: "1", read: true }, { id: "2" }], alerts: [{}] };
  assert.equal(unreadWork(team), 2);
  team.alerts = [];
  team.requests[1].read = true;
  assert.equal(unreadWork(team), 0);
  assert.equal(team.requests.length, 2);
});

const projects = [{ id: "one" }];
const link = { id: "a", title: "New world", project_id: "one", identifier: "DEMO-1" };
const open = { id: "a", name: "Review", project_id: "one", pending: 2, available: true };
const ready = { ...open, id: "b", pending: 0 };
test("one shortcut per review, preserve approval rows and restrict current projects", () => {
  const split = reviewSections(projects, [open, ready], [link, link, { ...link, id: "c", project_id: "other" }]);
  assert.deepEqual(split.other, [ready]);
  assert.equal(split.testing.length, 1);
  assert.equal(split.testing[0].name, link.title);
  assert.equal(reviewHint(split.testing[0], true), "DEMO-1 · 2 checks remaining");
  assert.equal(reviewHint(split.other[0], false), "Ready for review");
});

test("a held checklist remains accessible without suggesting approval", () => {
  const { testing } = reviewSections(projects, [], [link]);
  assert.equal(reviewHint(testing[0], true), "DEMO-1 · Open checklist");
  assert.deepEqual(reviewSections(projects, [open, ready]), { testing: [open], other: [ready] });
});
