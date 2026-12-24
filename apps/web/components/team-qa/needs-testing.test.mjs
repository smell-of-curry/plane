/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { needsTestingHref, needsTestingPath, uniqueNeedsTesting } from "./needs-testing-links.ts";

test("needs testing links go straight to the current review hash", () => {
  assert.equal(needsTestingPath("ws"), "/api/workspaces/ws/team/qa/needs-testing/");
  assert.equal(needsTestingHref("ws", "PRJ-12"), "/ws/browse/PRJ-12/#qa");
});

test("needs testing rows drop blanks and keep the first copy of each review", () => {
  assert.deepEqual(
    uniqueNeedsTesting([
      { id: "a", identifier: "PRJ-1", title: "Demo" },
      { id: "a", identifier: "PRJ-1", title: "Demo again" },
      { id: "", identifier: "PRJ-2", title: "Skip" },
      { id: "b", identifier: "PRJ-3", title: "Hub" },
      { id: "c", identifier: "", title: "No id" },
    ]),
    [
      { id: "a", identifier: "PRJ-1", title: "Demo" },
      { id: "b", identifier: "PRJ-3", title: "Hub" },
    ]
  );
  assert.deepEqual(uniqueNeedsTesting(null), []);
});
