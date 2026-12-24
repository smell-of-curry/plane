/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { itemPath, peoplePath, personById } from "./helpers";
import type { TeamCheck, TeamIndex, TeamPerson, TeamTask, TeamWait } from "./types";

export type WorkIndex = Pick<TeamIndex, "people" | "me" | "requests">;

const idleReasons: Record<string, string> = {
  paused: "Paused by a workspace administrator.",
  no_projects: "No projects shared with you.",
  no_work: "No open work in projects you can access.",
  automation_off: "Agent automation is turned off for this workspace.",
  chat_only: "Can chat, but has no permission to do project work.",
  not_started: "Assigned work has not started.",
  handed_off: "Finished its part. The work is in review or with a person.",
  work_paused: "All current work is paused.",
};

export const idleReason = (person: TeamPerson) => {
  if (!person.idle || person.waiting?.length) return "";
  if (["no_work", "not_started", "handed_off"].includes(person.idle)) {
    if (person.agent_role === "manager") return "Checks active updates for missing decisions, owners and acceptance criteria.";
    if (person.agent_role === "reviewer") return "Checks linked pull requests for new revisions. No review running.";
    if (person.agent_role === "engineer") return "Looks for unassigned coding work with a brief and cleared blockers. No coding run active.";
  }
  return idleReasons[person.idle] ?? "";
};

const actions: Record<string, string> = {
  question: "Answer the question",
  asset: "Attach the requested file",
  decision: "Make the decision",
  review: "Complete the requested review",
  qa_build: "Publish a preview build to test",
  qa_answer: "Answer the open QA question on the review",
  qa_checks: "Finish the claimed or requested checks",
  qa_blocked: "Unblock the stopped check",
  qa_fix: "Fix the failed check and publish a new build",
};

export const nextAction = (wait: TeamWait) =>
  wait.target && !wait.on.length
    ? "Assign an owner to resolve this blocker"
    : wait.target
    ? `Finish ${wait.target.identifier} · ${wait.target.name}`
    : (actions[wait.kind] ?? "Respond to the request");

const unowned: Record<string, string> = {
  qa_build: "a verified preview build",
  qa_answer: "a project lead",
  qa_blocked: "a project lead",
  qa_checks: "an available QA tester",
  qa_fix: "the engineer on this item",
};

const blockerLabel = (wait: TeamWait) =>
  wait.target ? [wait.target.identifier, wait.target.name].filter(Boolean).join(" · ") : "";

export const waitingOn = (wait: TeamWait, index: WorkIndex, owner: string) =>
  wait.on
    .map((id) => {
      if (id === owner) return id === index.me ? "your own work" : "their own work";
      return id === index.me ? "you" : personById(index.people, id)?.name;
    })
    .filter(Boolean)
    .join(", ") ||
  (wait.kind === "blocker" ? blockerLabel(wait) : "") ||
  (unowned[wait.kind] ?? "someone who can no longer open this project. Reassign the request");

/** The viewer already receives the full text of requests sent to them. Admins receive wait.summary from the API. */
const ownRequest = (wait: TeamWait, index: WorkIndex) =>
  index.requests.find((request) => `request:${request.id}` === wait.id && request.recipient_id === index.me);

export const waitText = (wait: TeamWait, index: WorkIndex) =>
  ownRequest(wait, index)?.text || wait.summary || (wait.kind === "blocker" ? wait.target?.name || "" : "");

/** Hide a work card when the same item is already shown as a wait. Distinct waits stay listed. */
export const openTasks = (person: TeamPerson) => {
  const held = new Set((person.waiting ?? []).map((wait) => wait.identifier).filter(Boolean));
  return (person.work ?? []).filter((task) => !held.has(task.identifier));
};

export const waitHref = (slug: string, wait: TeamWait, index: WorkIndex) => {
  const source = ownRequest(wait, index) ?? wait;
  if (source.room_id && source.message_id != null)
    return peoplePath(slug, source.room_id, { message: String(source.message_id) });
  if (wait.target) return itemPath(slug, wait.target.identifier);
  return wait.identifier ? itemPath(slug, wait.identifier) + (wait.qa ? "#qa" : "") : undefined;
};

export const checkLabel = (check: TeamCheck) =>
  [
    check.claimed && `${check.claimed} claimed`,
    check.requested && `${check.requested} requested`,
    check.on_hold && "on hold for a QA question",
  ]
    .filter(Boolean)
    .join(" · ");

export const stateLabels: Record<TeamTask["status"], string> = {
  running: "Working",
  waiting: "Waiting",
  queued: "Queued",
  assigned: "Assigned",
  delivered: "In review",
  recovering: "Recovering",
  held: "Blocked",
  failed: "Needs help",
  manual: "Handed off",
  paused: "Paused",
};

export function taskStatus(person: TeamPerson, task: TeamTask) {
  const review = person.qa?.find((row) => row.identifier === task.identifier);
  const question = person.questions?.find((row) => row.identifier === task.identifier);
  let label = stateLabels[task.status];
  if (person.paused) label = "Paused";
  else if (task.status === "assigned" && person.automated) label = "Assigned · no active run";
  else if (task.status === "assigned" && task.state_group === "started") label = "In progress";
  else if (task.status === "waiting" && question) label = "Waiting for an answer";
  else if (task.status === "waiting" && review) label = "Waiting on QA";
  return { label, updated: (question || review)?.updated_at ?? task.updated_at, qa: Boolean(review) };
}

/** Both values are calendar dates (YYYY-MM-DD), so a plain comparison is timezone safe. */
export const isOverdue = (target: string | null | undefined, today: string) => Boolean(target && target < today);

export type BoardWait = { person: TeamPerson; wait: TeamWait };

/** Keep every distinct next action but show each person's work item only once. */
export function groupWaits(rows: BoardWait[]) {
  const groups = new Map<string, { person: TeamPerson; items: TeamWait[] }>();
  for (const { person, wait } of rows) {
    const key = `${person.id}:${wait.identifier || wait.id}`;
    const group = groups.get(key);
    if (group) group.items.push(wait);
    else groups.set(key, { person, items: [wait] });
  }
  return [...groups.values()];
}

/** Waits on the viewer first, then the oldest. The viewer leads the busy list. Agents and requested QA work follow. */
export function boardRows(index: WorkIndex) {
  const waits: BoardWait[] = index.people.flatMap((person) =>
    (person.waiting ?? []).map((wait) => ({ person, wait }))
  );
  const mine = (row: BoardWait) => Number(row.wait.on.includes(index.me));
  waits.sort((a, b) => mine(b) - mine(a) || Date.parse(a.wait.since) - Date.parse(b.wait.since));
  const busy = index.people.filter((person) => openTasks(person).length || person.checks?.length);
  const rank = (person: TeamPerson) =>
    person.id === index.me ? 0 : person.automated ? 1 : person.checks?.length ? 2 : 3;
  busy.sort((a, b) => rank(a) - rank(b));
  const active = new Set([...busy.map((person) => person.id), ...waits.map(({ person }) => person.id)]);
  return { waits, busy, idle: index.people.filter((person) => !active.has(person.id)) };
}
