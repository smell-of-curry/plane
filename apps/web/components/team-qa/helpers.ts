/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import type { Build, Entry, QueueItem, Review, TestCase, TestStatus } from "./types";

export const stateLabels: Record<TestStatus, string> = {
  untested: "Not started",
  claimed: "In progress",
  passed: "Passed",
  failed: "Failed",
  blocked: "Blocked",
  retest: "Needs retesting",
  exception: "Exception accepted",
};

export function displayDate(value: string | number | null) {
  if (!value) return "";
  return new Date(value).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
}

export function progress(checks: Pick<TestCase, "status">[]) {
  const passed = checks.filter((item) => item.status === "passed").length;
  const excepted = checks.filter((item) => item.status === "exception").length;
  const pending = checks.length - passed - excepted;
  return { passed, excepted, pending, ready: !!checks.length && !pending };
}

export function queue(items: QueueItem[]) {
  const answer = items.filter((row) => row.available && row.needs_answer);
  const claimed = items.filter((row) => row.available && !row.needs_answer && row.mine);
  const open = items.filter((row) => row.available && !row.needs_answer && !row.mine && row.open_checks);
  return answer.concat(claimed, open);
}

export function queueAction(row: QueueItem) {
  if (!row.available) return row.paused ? "Paused" : "Preview is not ready";
  if (row.needs_answer) return "Answer a question";
  if (row.mine) return `${row.mine} in progress`;
  return `${row.open_checks} available`;
}

export function selectable(status: TestStatus) {
  return status === "untested" || status === "blocked" || status === "retest";
}

export function canEditChecks(review: Review, build: Build) {
  return (
    review.can_test &&
    review.tracking &&
    !review.paused &&
    build.available &&
    !build.approved_at &&
    !build.superseded_at
  );
}

export function canStart(review: Review, build: Build) {
  return canEditChecks(review, build) && !build.questions;
}

export function checkActions(review: Review, build: Build, item: TestCase) {
  const mine = ownsCheck(item, review.me);
  const open = canEditChecks(review, build);
  const closed = !!(build.approved_at || build.superseded_at);
  return {
    start: canStart(review, build) && selectable(item.status),
    record: open && mine,
    manage: open && review.can_manage,
    release: review.can_test && !closed && item.status === "claimed" && (mine || review.can_manage),
    history: review.can_test && closed,
  };
}

export function ownsCheck(item: TestCase, me: string) {
  return item.status === "claimed" && item.tester_id === me;
}

export function matchesCheck(item: TestCase, state: string, device: string, me: string, available: boolean) {
  if (device && item.platform !== "Any" && item.platform !== device) return false;
  if (state === "mine") return ownsCheck(item, me);
  if (state === "available") return available && selectable(item.status);
  if (state === "attention") return ["failed", "blocked", "retest"].includes(item.status);
  if (state === "passed") return item.status === "passed";
  return true;
}

export function checkDevices(checks: TestCase[]) {
  return [...new Set(checks.map((item) => item.platform).filter((device) => device !== "Any"))];
}

export function testingState(review: Review, build: Build) {
  if (build.superseded_at) return "past";
  if (build.approved_at) return "approved";
  if (review.paused) return "paused";
  if (!build.available || !review.tracking) return "unavailable";
  if (build.questions) return "question";
  if (!build.checks.length) return "empty";
  if (progress(build.checks).ready) return "complete";
  if (!review.can_test) return "readonly";
  if (build.checks.some((row) => ownsCheck(row, review.me))) return "mine";
  if (build.checks.some((row) => selectable(row.status))) return "ready";
  return "taken";
}

/** Only separate an explicit instruction. Preserve the entire original expectation otherwise. */
export function expectedSteps(text: string) {
  const split = text.match(/^([\s\S]+?[.!?])\s+(On failure,\s+[\s\S]+)$/i);
  return split ? { expectation: split[1], evidence: split[2] } : { expectation: text, evidence: "" };
}

/** The API returns decisions newest first, scoped to the selected build. */
export function answerForTesters(records: Entry[]) {
  const decision = records.find((row) => row.action === "clarify");
  const answer = decision?.details.answer;
  return decision && typeof answer === "string" && answer.trim()
    ? { answer: answer.trim(), actor: decision.actor, at: decision.at }
    : null;
}

export function compact(value: string) {
  return /^[a-f0-9]{40}$/.test(value) ? value.slice(0, 10) : value;
}

export function formFields(form: HTMLFormElement) {
  return Object.fromEntries(Array.from(new FormData(form)).filter(([, value]) => typeof value === "string"));
}

export function fileField(form: HTMLFormElement, field: "screenshot_id" | "evidence_id") {
  const file = new FormData(form).get("upload");
  return file instanceof File && file.size > 0 ? { file, field } : undefined;
}

export function errorMessage(error: unknown) {
  const response = (error as { response?: { data?: unknown } } | null)?.response;
  const body = response?.data;
  if (typeof body === "object" && body) {
    const value: unknown = Object.values(body).flat()[0];
    if (typeof value === "string") return value;
  }
  return "Could not save this change. Check your connection and reload the Review.";
}
