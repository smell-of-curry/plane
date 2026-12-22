/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { answerForTesters, compact, errorMessage, progress, queue, selectable } from "./helpers.ts";

test("show the latest lead answer beside the checks for this build", () => {
  const old = { action: "clarify", actor: "Lead", at: "earlier", details: { answer: "Use a placeholder." } };
  const latest = { ...old, at: "today", details: { answer: "Use the final texture." } };
  const noise = { ...old, action: "prepared", details: { answer: "Ignore" } };
  assert.deepEqual(answerForTesters([noise, latest, old]), {
    answer: "Use the final texture.",
    actor: "Lead",
    at: "today",
  });
  assert.equal(answerForTesters([noise]), null);
  assert.equal(answerForTesters([{ ...latest, details: { answer: {} } }, old]), null);
});

test("only explicit decisions count, even if automation passed", () => {
  assert.equal(progress([]).ready, false);
  const approved = [{ status: "passed" }, { status: "exception" }];
  assert.deepEqual(progress(approved), { passed: 1, excepted: 1, pending: 0, ready: true });
  for (const status of ["failed", "blocked", "claimed", "untested", "retest"]) {
    assert.equal(progress([...approved, { status, run: { status: "passed" } }]).ready, false);
  }
});

test("My work only shows available previews with outstanding checks", () => {
  const rows = [
    { id: 1, available: true, mine: 0, open_checks: 2 },
    { id: 2, available: true, mine: 1, open_checks: 0 },
    { id: 3, available: false, mine: 1, open_checks: 0 },
    { id: 4, available: true, mine: 0, open_checks: 0 },
  ];
  assert.deepEqual(
    queue(rows).map((row) => row.id),
    [2, 1]
  );
  assert.equal(rows[0].id, 1);
  for (const status of ["failed", "passed", "exception", "claimed"]) assert.equal(selectable(status), false);
  for (const status of ["untested", "retest", "blocked"]) assert.equal(selectable(status), true);
});

test("release names and API conflicts remain readable", () => {
  assert.equal(compact("v5.11.0"), "v5.11.0");
  assert.equal(compact("a".repeat(40)), "a".repeat(10));
  assert.equal(errorMessage({ response: { data: { detail: "This check is taken." } } }), "This check is taken.");
  assert.equal(errorMessage({ response: { data: { actual: ["Required"] } } }), "Required");
  assert.doesNotMatch(errorMessage({ response: { data: "<unsafe>" } }), /unsafe/);
});
