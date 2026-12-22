/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useState } from "react";
import Link from "next/link";
import { Avatar } from "@makeplane/propel/components/avatar";
import { calculateTimeAgo, cn, getFileURL } from "@plane/utils";
import type { AgentTask } from "../team-nav/types";
import { itemPath } from "./helpers";
import type { TeamPerson } from "./types";

const stateLabels: Record<AgentTask["status"], string> = {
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
const runLabels = {
  pending: "Queued",
  running: "Working",
  completed: "Finished",
  failed: "Failed",
  cancelled: "Cancelled",
};

function activity(person: TeamPerson, task: AgentTask) {
  const review = person.qa?.find((row) => row.identifier === task.identifier);
  const question = person.questions?.find((row) => row.identifier === task.identifier);
  let label = stateLabels[task.status];
  if (person.paused) label = "Paused";
  else if (task.status === "assigned") label = "Assigned · no active run";
  else if (task.status === "waiting" && question) label = "Waiting for an answer";
  else if (task.status === "waiting" && review) label = "Waiting on QA";
  const updated = (question || review)?.updated_at ?? task.updated_at;
  return { label, updated, qa: Boolean(review) };
}

export function AgentStatus({ person, compact = false }: { person: TeamPerson; compact?: boolean }) {
  const task = person.work?.[0];
  const state = person.paused ? "paused" : task?.status;
  if (compact && !state) return null;
  const label = !compact && task ? activity(person, task).label : state ? stateLabels[state] : "Idle";
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded text-caption-md-medium",
        state === "running" ? "text-accent-primary" : state === "failed" ? "text-danger-primary" : "text-tertiary"
      )}
      title={task ? `${label} · ${task.identifier} ${task.name}` : "Automated teammate"}
    >
      {state && <span aria-hidden className="size-1.5 rounded-full bg-current" />}
      {label}
    </span>
  );
}

export function AgentWork({ slug, person }: { slug: string; person: TeamPerson }) {
  const [expanded, setExpanded] = useState(false);
  const tasks = person.work ?? [];
  return (
    <section aria-label={`Current work for ${person.name}`} className="mb-4 space-y-2">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-body-sm-medium text-primary">Current work</h3>
        <AgentStatus person={person} />
      </div>
      {!tasks.length ? (
        <p className="text-body-xs-regular text-secondary">
          {person.paused ? "Paused by a workspace administrator." : "No current work in projects you can access."}
        </p>
      ) : (
        <ul className="space-y-1">
          {(expanded ? tasks : tasks.slice(0, 3)).map((task) => {
            const detail = activity(person, task);
            return (
              <li key={task.id}>
                <Link
                  className="block space-y-1 rounded-md border border-subtle p-2 hover:bg-layer-1-hover focus-visible:ring-2 focus-visible:ring-accent-strong"
                  href={itemPath(slug, task.identifier) + (detail.qa ? "#qa" : "")}
                >
                  <span className="flex items-center justify-between gap-2 text-body-xs-medium">
                    <span className="text-accent-primary">{task.identifier}</span>
                    <span className="text-right text-secondary">{detail.label}</span>
                  </span>
                  <span className="block text-body-sm-medium break-words text-primary">{task.name}</span>
                  <span className="block truncate text-caption-md-regular text-tertiary">
                    {task.project} · {task.state}
                  </span>
                  {detail.updated && (
                    <time className="block text-caption-md-regular text-tertiary" dateTime={detail.updated}>
                      Updated {calculateTimeAgo(detail.updated)}
                    </time>
                  )}
                </Link>
              </li>
            );
          })}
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
  onMessage,
}: {
  slug: string;
  agents: TeamPerson[];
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
          <AgentWork slug={slug} person={agent} />
        </article>
      ))}
    </section>
  );
}
