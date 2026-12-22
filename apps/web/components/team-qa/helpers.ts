/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import type { Entry, QueueItem, TestCase, TestStatus } from "./types";

export const stateLabels: Record<TestStatus, string> = {
  untested: "Untested",
  claimed: "Claimed",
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
  const claimed = items.filter((row) => row.available && row.mine);
  return claimed.concat(items.filter((row) => row.available && !row.mine && row.open_checks));
}

export function selectable(status: TestStatus) {
  return status === "untested" || status === "blocked" || status === "retest";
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
