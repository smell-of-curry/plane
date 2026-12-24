/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  answerForTesters,
  canStart,
  checkActions,
  checkDevices,
  compact,
  errorMessage,
  expectedSteps,
  matchesCheck,
  latestResult,
  latestClientRun,
  resultFields,
  revisedSpec,
  validDrop,
  progress,
  queue,
  queueAction,
  selectable,
  testingState,
} from "./helpers.ts";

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
    { id: 1, available: true, paused: false, mine: 0, open_checks: 2, needs_answer: false },
    { id: 2, available: true, paused: false, mine: 1, open_checks: 0, needs_answer: false },
    { id: 3, available: false, paused: true, mine: 1, open_checks: 0, needs_answer: false },
    { id: 4, available: true, paused: false, mine: 0, open_checks: 0, needs_answer: false },
  ];
  assert.deepEqual(
    queue(rows).map((row) => row.id),
    [2, 1]
  );
  assert.equal(rows[0].id, 1);
  for (const status of ["failed", "passed", "exception", "claimed"]) assert.equal(selectable(status), false);
  for (const status of ["untested", "retest", "blocked"]) assert.equal(selectable(status), true);
});

test("leads see held questions first, testers keep claimed work and never a hold to start", () => {
  const rows = [
    { id: 1, available: true, paused: false, mine: 0, open_checks: 2, needs_answer: false },
    { id: 2, available: true, paused: false, mine: 1, open_checks: 0, needs_answer: false },
    { id: 3, available: true, paused: false, mine: 0, open_checks: 0, needs_answer: true },
    { id: 4, available: true, paused: false, mine: 1, open_checks: 0, needs_answer: true },
    { id: 5, available: false, paused: true, mine: 0, open_checks: 0, needs_answer: true },
    { id: 6, available: false, paused: false, mine: 1, open_checks: 0, needs_answer: false },
    { id: 7, available: true, paused: false, mine: 0, open_checks: 0, needs_answer: false },
  ];
  assert.deepEqual(
    queue(rows).map((row) => row.id),
    [3, 4, 2, 1]
  );
  assert.equal(queueAction(rows[2]), "Answer a question");
  assert.equal(queueAction(rows[1]), "1 in progress");
  assert.equal(queueAction(rows[0]), "2 available");
  assert.equal(queueAction(rows[4]), "Paused");
  assert.equal(queueAction(rows[5]), "Preview is not ready");
  assert.equal(queueAction({ ...rows[4], paused: false }), "Preview is not ready");
});

test("release names and API conflicts remain readable", () => {
  assert.equal(compact("v5.11.0"), "v5.11.0");
  assert.equal(compact("a".repeat(40)), "a".repeat(10));
  assert.equal(errorMessage({ response: { data: { detail: "This check is taken." } } }), "This check is taken.");
  assert.equal(errorMessage({ response: { data: { actual: ["Required"] } } }), "Required");
  assert.doesNotMatch(errorMessage({ response: { data: "<unsafe>" } }), /unsafe/);
});

const review = { can_test: true, can_manage: false, me: "alex", tracking: true, paused: false };
const check = { status: "untested", platform: "PC" };
const preview = { available: true, questions: "", checks: [check] };
const mine = { ...check, status: "claimed", tester_id: review.me };

test("show the next step and never offer a new start on a held or closed preview", () => {
  assert.equal(testingState(review, preview), "ready");
  assert.equal(canStart(review, preview), true);
  for (const [state, person, changes] of [
    ["question", {}, { questions: "What should happen?" }],
    ["approved", {}, { approved_at: "today" }],
    ["past", {}, { approved_at: "today", superseded_at: "later" }],
    ["paused", { paused: true }, {}],
    ["unavailable", {}, { available: false }],
    ["unavailable", { tracking: false }, {}],
    ["readonly", { can_test: false }, {}],
  ]) {
    const user = { ...review, ...person };
    const build = { ...preview, ...changes };
    assert.equal(testingState(user, build), state);
    assert.equal(canStart(user, build), false);
    assert.equal(matchesCheck(check, "available", "", user.me, canStart(user, build)), false);
  }
});

test("claimed work stays visible while a lead question holds new starts", () => {
  const build = { ...preview, checks: [mine, check] };
  assert.equal(testingState(review, build), "mine");
  const held = { ...build, questions: "Which reward?" };
  assert.equal(testingState(review, held), "question");
  assert.equal(canStart(review, held), false);
  assert.ok(matchesCheck(mine, "mine", "PC", review.me, false));
  assert.ok(!matchesCheck(mine, "mine", "", "other", true));
  assert.ok(!matchesCheck({ ...mine, status: "passed" }, "mine", "", review.me, true));
  assert.equal(testingState(review, { ...preview, checks: [] }), "empty");
  assert.equal(testingState(review, { ...preview, checks: [{ ...mine, tester_id: "other" }] }), "taken");
  assert.equal(
    testingState(review, { ...preview, checks: [{ status: "passed" }, { status: "exception" }] }),
    "complete"
  );
});

test("show all compatible checks for a device and respect the status filter", () => {
  const mobile = { platform: "Mobile", status: "retest" };
  const any = { platform: "Any", status: "passed" };
  const rows = [check, mobile, mine, any];
  assert.deepEqual(checkDevices(rows), ["PC", "Mobile"]);
  const filter = (state, platform) => rows.filter((row) => matchesCheck(row, state, platform, review.me, true));
  assert.deepEqual(filter("all", ""), rows);
  assert.deepEqual(filter("all", "Mobile"), [mobile, any]);
  assert.deepEqual(filter("available", "Mobile"), [mobile]);
  assert.deepEqual(filter("passed", "PC"), [any]);
  assert.deepEqual(filter("attention", ""), [mobile]);
  assert.deepEqual(filter("mine", "Mobile"), []);
  assert.deepEqual(filter("available", ""), [check, mobile]);
});

test("preserve full expectations, separating only explicitly labelled evidence instructions", () => {
  const expectation = "One tile flips. The text fits.";
  const evidence = "On failure, record the tap. Include the result.";
  assert.deepEqual(expectedSteps(expectation + " " + evidence), { expectation, evidence });
  for (const original of ["Record the tap.", "On failure, record a clip.", "Keep the item on failure, then retry."]) {
    assert.deepEqual(expectedSteps(original), { expectation: original, evidence: "" });
  }
});

test("a lead can manage someone else's check but only its tester can submit a result", () => {
  const lead = { ...review, me: "lead", can_manage: true };
  const actions = checkActions(lead, preview, mine);
  assert.equal(actions.manage, true);
  assert.equal(actions.release, true);
  assert.equal(actions.start, false);
  assert.equal(actions.record, false);
  const held = { ...preview, questions: "Which reward?" };
  assert.equal(checkActions(lead, held, check).start, false);
  assert.equal(checkActions(review, held, mine).record, true);
  assert.equal(checkActions({ ...review, me: "other" }, preview, mine).release, false);
});

test("an unavailable build permits releasing a check, closed builds allow only historical evidence", () => {
  const lead = { ...review, can_manage: true };
  const paused = checkActions({ ...lead, paused: true }, { ...preview, available: false }, mine);
  assert.deepEqual(paused, {
    start: false,
    record: false,
    context: false,
    manage: false,
    release: true,
    history: false,
  });
  for (const changes of [{ approved_at: "today" }, { superseded_at: "today" }]) {
    const build = { ...preview, ...changes };
    const closed = checkActions(lead, build, mine);
    assert.deepEqual(closed, {
      start: false,
      record: false,
      context: false,
      manage: false,
      release: false,
      history: true,
    });
    assert.ok(!checkActions({ ...lead, can_test: false }, build, mine).history);
  }
});

test("supplemental evidence stays open for teammates without changing the latest decision", () => {
  const decision = { action: "failed", actor: "Sam" };
  const entries = [{ action: "context" }, { action: "claim" }, decision, { action: "partial" }];
  assert.equal(latestResult(entries), decision);
  assert.equal(latestResult(entries.slice(0, 2)), undefined);
  for (const status of ["claimed", "passed", "failed", "untested", "partial"]) {
    const row = { status, tester_id: "other" };
    assert.equal(checkActions(review, preview, row).context, true);
    assert.equal(checkActions(review, preview, row).record, false);
    assert.equal(checkActions({ ...review, can_test: false }, preview, row).context, false);
  }
});

test("partial coverage stays visible and claimable without counting as a pass", () => {
  const partial = { ...check, status: "partial" };
  assert.equal(progress([partial]).ready, false);
  assert.equal(progress([partial]).passed, 0);
  assert.equal(checkActions(review, preview, partial).start, true);
  for (const state of ["attention", "partial", "available"])
    assert.ok(matchesCheck(partial, state, "PC", review.me, true));
  assert.ok(!matchesCheck(partial, "passed", "PC", review.me, true));
});

test("inline revision preserves setup and device constraints without copying claims", () => {
  const spec = {
    action: "Join",
    setup: "Warm",
    expected: "Walk.",
    platform: "Xbox",
    pack: "fresh",
    players: 2,
    save: "either",
    target: "coding",
  };
  for (const field of ["action", "setup", "expected"]) {
    assert.deepEqual(revisedSpec({ ...mine, ...spec }, field, "New"), { ...spec, [field]: "New" });
  }
});

test("file drop respects photo-only fields and never silently drops extra files", () => {
  const photo = { type: "image/png", size: 10 },
    clip = { type: "video/mp4", size: 5 };
  assert.ok(validDrop([photo], true));
  assert.ok(validDrop([clip]));
  assert.ok(!validDrop([clip], true));
  for (const files of [[], [photo, clip], [{ ...photo, size: 0 }], [{ type: "text/plain", size: 12 }]])
    assert.ok(!validDrop(files));
});

test("only show proof for the active bot run and matching capture", () => {
  const file = { name: "grid.png" };
  const details = { manager_run: "new", sha256: "verified" };
  const result = { action: "Client QA passed", details, actor: "Quinn" };
  const proof = { action: "Preview evidence", details, file };
  const stale = { ...proof, details: { ...details, manager_run: "old" } };
  const run = { id: "new" };
  assert.equal(latestClientRun({ records: [result] }), null);
  assert.equal(latestClientRun({ run, records: [{ ...result, details: stale.details }] }), null);
  assert.equal(latestClientRun({ run, records: [result, stale] }).file, null);
  assert.equal(latestClientRun({ run, records: [result, proof] }).file, file);
  assert.equal(
    latestClientRun({ run, records: [{ ...result, action: "Client QA failed" }, result, proof] }).file,
    null
  );
  assert.equal(latestResult([result, proof]), undefined);
});

test("one failure lists each affected device once, primary first, without changing the pass device", () => {
  const data = new FormData();
  data.set("device", "Xbox");
  data.set("actual", "The preview never opened.");
  for (const option of ["PC", "Mobile", "Xbox", "Mobile", "Any"]) data.append("other_device", option);
  assert.deepEqual(resultFields("failed", data), {
    device: "Xbox, PC, Mobile",
    actual: "The preview never opened.",
  });
  for (const mode of ["passed", "context", "blocked", "late report", "retest", "exception"]) {
    assert.deepEqual(resultFields(mode, data), { device: "Xbox", actual: "The preview never opened." });
  }
  data.set("device", "");
  assert.equal(resultFields("failed", data).device, "");
  data.set("device", "PC");
  data.delete("other_device");
  assert.equal(resultFields("failed", data).device, "PC");
});
