/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { withWork } from "./directory.ts";

const person = {
  id: "person",
  name: "Current",
  projects: ["project"],
  automated: true,
  paused: false,
  permissions: "qa",
};
const index = { me: "me", admin: true, people: [person] };
const work = { ...index, people: [{ ...person, name: "Stale", waiting: [{ summary: "private question" }] }] };

test("the fast index is usable before work arrives, and only work fields are added", () => {
  assert.equal(withWork(index), index);
  const row = withWork(index, work).people[0];
  assert.equal(row.name, "Current");
  assert.equal(row.waiting[0].summary, "private question");
  assert.equal(person.waiting, undefined);
});

test("late work cannot restore removed projects, admin questions, or other accounts", () => {
  for (const change of [
    { me: "next" },
    { admin: false },
    { people: [] },
    { people: [{ ...person, projects: ["other"] }] },
    { people: [{ ...person, automated: false }] },
    { people: [{ ...person, permissions: "" }] },
    { people: [{ ...person, paused: true }] },
  ]) {
    const current = { ...index, ...change };
    assert.deepEqual(withWork(current, work), current);
  }
});
