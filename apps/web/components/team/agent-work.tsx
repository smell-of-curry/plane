/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useState } from "react";
import Link from "next/link";
import { Avatar } from "@makeplane/propel/components/avatar";
import { calculateTimeAgo, cn, getFileURL, renderFormattedDate, renderFormattedPayloadDate } from "@plane/utils";
import { itemPath } from "./helpers";
import type { TeamCheck, TeamPerson, TeamTask, TeamWait } from "./types";
import {
  checkLabel,
  groupWaits,
  idleReason,
  isOverdue,
  nextAction,
  openTasks,
  stateLabels,
  taskStatus,
  waitHref,
  waitText,
  waitingOn,
} from "./work-summary";
import type { WorkIndex } from "./work-summary";

const card =
  "block space-y-1 rounded-md border border-subtle p-2 hover:bg-layer-1-hover focus-visible:ring-2 focus-visible:ring-accent-strong";
const runLabels = {
  pending: "Queued",
  running: "Working",
  completed: "Finished",
  failed: "Failed",
  cancelled: "Cancelled",
};

export function AgentStatus({ person, compact = false }: { person: TeamPerson; compact?: boolean }) {
  const task = person.work?.[0];
  const state = person.paused ? "paused" : task?.status ?? (person.waiting?.length ? "waiting" : undefined);
  if (compact && !state) return null;
  const label = !compact && task ? taskStatus(person, task).label : state ? stateLabels[state] : person.automated && person.idle === "no_work" ? "Between tasks" : "Idle";
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded text-caption-md-medium",
        state === "running" ? "text-accent-primary" : state === "failed" ? "text-danger-primary" : "text-tertiary"
      )}
      title={
        task
          ? `${label} · ${task.identifier} ${task.name}`
          : idleReason(person) || (person.automated ? "Automated teammate" : "Member")
      }
    >
      {state && <span aria-hidden className="size-1.5 rounded-full bg-current" />}
      {label}
    </span>
  );
}

export function TaskCard({ slug, person, task }: { slug: string; person: TeamPerson; task: TeamTask }) {
  const detail = taskStatus(person, task);
  const overdue = isOverdue(task.target_date, renderFormattedPayloadDate(new Date()) ?? "");
  return (
    <Link className={card} href={itemPath(slug, task.identifier) + (detail.qa ? "#qa" : "")}>
      <span className="flex items-center justify-between gap-2 text-body-xs-medium">
        <span className="text-accent-primary">{task.identifier}</span>
        <span className="text-right text-secondary">{detail.label}</span>
      </span>
      <span className="block text-body-sm-medium break-words text-primary">{task.name}</span>
      <span className="block truncate text-caption-md-regular text-tertiary">
        {task.project} · {task.state}
      </span>
      <span className="flex flex-wrap gap-x-2 text-caption-md-regular text-tertiary">
        {task.start_date && <span>Starts {renderFormattedDate(task.start_date)}</span>}
        {task.target_date && (
          <span className={cn(overdue && "text-danger-primary")}>
            {overdue ? "Overdue" : "Due"} {renderFormattedDate(task.target_date)}
          </span>
        )}
        {detail.updated && <time dateTime={detail.updated}>Updated {calculateTimeAgo(detail.updated)}</time>}
      </span>
    </Link>
  );
}

export function WaitCard(props: { slug: string; person: TeamPerson; items: TeamWait[]; index: WorkIndex }) {
  const { slug, person, items, index } = props;
  const first = items[0];
  const subject = [first.identifier, first.name || first.project].filter(Boolean).join(" · ");
  return (
    <div className="divide-y divide-subtle overflow-hidden rounded-md border border-subtle">
      {subject && <div className="px-2 py-1 text-body-xs-medium break-words text-secondary">{subject}</div>}
      {items.map((wait) => {
        const href = waitHref(slug, wait, index);
        const text = waitText(wait, index);
        const body = (
          <>
            <span className="block text-body-xs-medium break-words text-primary">
              {person.id === index.me ? "You are" : `${person.name} is`} waiting on {waitingOn(wait, index, person.id)}
            </span>
            {text && !wait.target && <span className="block text-body-xs-regular break-words text-secondary">{text}</span>}
            <span className="block text-body-xs-regular break-words text-secondary">{nextAction(wait)}</span>
            <time className="block text-caption-md-regular text-tertiary" dateTime={wait.since}>
              Since {calculateTimeAgo(wait.since)}
            </time>
          </>
        );
        return href ? (
          <Link key={wait.id} className="block space-y-1 p-2 hover:bg-layer-1-hover focus-visible:ring-inset" href={href}>
            {body}
          </Link>
        ) : (
          <div key={wait.id} className="space-y-1 p-2">{body}</div>
        );
      })}
    </div>
  );
}

export function CheckCard({ slug, check }: { slug: string; check: TeamCheck }) {
  return (
    <Link className={card} href={`${itemPath(slug, check.identifier)}#qa`}>
      <span className="flex items-center justify-between gap-2 text-body-xs-medium">
        <span className="text-accent-primary">{check.identifier}</span>
        <span className="text-right text-secondary">QA checks: {checkLabel(check)}</span>
      </span>
      <span className="block text-body-sm-medium break-words text-primary">{check.name}</span>
      <span className="flex flex-wrap gap-x-2 text-caption-md-regular text-tertiary">
        <span>{check.project}</span>
        <time dateTime={check.updated_at}>Updated {calculateTimeAgo(check.updated_at)}</time>
      </span>
    </Link>
  );
}

export function LastActivity({ slug, person }: { slug: string; person: TeamPerson }) {
  // An older API response has no field. Do not report that as silence.
  if (person.last_activity === undefined) return null;
  if (!person.last_activity)
    return <p className="text-caption-md-regular text-tertiary">No shared project activity in the last 21 days.</p>;
  const { at, identifier } = person.last_activity;
  return (
    <p className="text-caption-md-regular text-tertiary">
      Last project activity <time dateTime={at}>{calculateTimeAgo(at)}</time>
      {identifier && (
        <>
          {" on "}
          <Link className="text-accent-primary hover:underline" href={itemPath(slug, identifier)}>
            {identifier}
          </Link>
        </>
      )}
    </p>
  );
}

export function AgentWork({ slug, person, index }: { slug: string; person: TeamPerson; index: WorkIndex }) {
  const [expanded, setExpanded] = useState(false);
  const tasks = openTasks(person);
  const waits = groupWaits((person.waiting ?? []).map((wait) => ({ person, wait })));
  const checks = person.checks ?? [];
  const reason = idleReason(person);
  return (
    <section aria-label={`Current work for ${person.name}`} className="mb-4 space-y-2">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-body-sm-medium text-primary">Current work</h3>
        {(person.automated || (person.work?.length ?? 0) > 0) && <AgentStatus person={person} />}
      </div>
      <LastActivity slug={slug} person={person} />
      {(reason || (!tasks.length && !checks.length && !waits.length)) && (
        <p className="text-body-xs-regular text-secondary">{reason || "No current work in projects you can access."}</p>
      )}
      {waits.length > 0 && (
        <ul className="space-y-1" aria-label="Waiting">
          {waits.map(({ items }) => (
            <li key={items[0].id}>
              <WaitCard slug={slug} person={person} items={items} index={index} />
            </li>
          ))}
        </ul>
      )}
      {checks.length > 0 && (
        <ul className="space-y-1" aria-label="QA assignments">
          {checks.map((check) => (
            <li key={check.identifier}>
              <CheckCard slug={slug} check={check} />
            </li>
          ))}
        </ul>
      )}
      {tasks.length > 0 && (
        <ul className="space-y-1" aria-label="Work items">
          {(expanded ? tasks : tasks.slice(0, 3)).map((task) => (
            <li key={task.id}>
              <TaskCard slug={slug} person={person} task={task} />
            </li>
          ))}
        </ul>
      )}
      {tasks.length > 3 && (
        <button
          type="button"
          className="text-body-xs-medium text-accent-primary hover:underline"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? "Show less" : `Show ${tasks.length - 3} more`}
        </button>
      )}
      {!!person.runs?.length && (
        <details className="pt-1" open>
          <summary className="cursor-pointer text-body-xs-medium text-secondary">
            Recent runs · {person.runs.length}
          </summary>
          <ul className="mt-1 space-y-1">
            {person.runs.map((run) => (
              <li key={`${run.identifier}-${run.status}-${run.updated_at}`}>
                <Link
                  className="flex items-center justify-between gap-2 text-body-xs-regular hover:underline"
                  href={itemPath(slug, run.identifier)}
                >
                  <span className="min-w-0 truncate text-accent-primary">
                    {run.identifier} · {run.name}
                  </span>
                  <span className="shrink-0 text-secondary">
                    {runLabels[run.status]}
                    {run.updated_at ? ` · ${calculateTimeAgo(run.updated_at)}` : ""}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

export function AgentDirectory({
  slug,
  agents,
  index,
  onMessage,
}: {
  slug: string;
  agents: TeamPerson[];
  index: WorkIndex;
  onMessage: (id: string) => void;
}) {
  return (
    <section aria-label="Agent activity" className="pt-2">
      <p className="mb-3 text-body-xs-regular text-secondary">
        Open a work item to see what needs attention. Only shared project activity appears here.
      </p>
      {!agents.length && <p className="text-body-sm-regular text-tertiary">No matching agents.</p>}
      {agents.map((agent) => (
        <article key={agent.id} className="mb-3 rounded-lg border border-subtle px-3">
          <button
            type="button"
            onClick={() => onMessage(agent.id)}
            className="my-1 flex w-full min-w-0 items-center gap-3 rounded-md py-2 text-left hover:bg-layer-1-hover focus-visible:ring-2 focus-visible:ring-accent-strong"
          >
            <Avatar size="md" src={getFileURL(agent.avatar ?? "")} alt="" fallback={agent.name[0]?.toUpperCase()} />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-body-sm-medium text-primary">{agent.name}</span>
              <span className="block truncate text-body-xs-regular text-tertiary">{agent.role}</span>
            </span>
            <span className="pr-1 text-body-xs-medium text-accent-primary">Message</span>
          </button>
          <AgentWork slug={slug} person={agent} index={index} />
        </article>
      ))}
    </section>
  );
}
