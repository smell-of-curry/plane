/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { demoFixture, demoTeam, isDemoMode, setDemoMode } from "../lib/demo.ts";

test("review demo fixtures are local synthetic data for each showcase path", () => {
  assert.ok(demoTeam.people.every((person) => person.id.startsWith("a") || person.id.startsWith("b")));
  assert.equal(demoFixture("/team/feed/").posts.length, 1);
  assert.equal(demoFixture("/project/states/").length, 3);
  assert.equal(demoFixture("/project/modules/")[0].name, "Mobile review");
  assert.equal(demoFixture("/team/qa/")[0].pending, 1);
});

test("demo network guard has an explicit off state", () => {
  setDemoMode(true);
  assert.equal(isDemoMode(), true);
  setDemoMode(false);
  assert.equal(isDemoMode(), false);
});
