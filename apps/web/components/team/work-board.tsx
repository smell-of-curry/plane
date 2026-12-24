/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useState } from "react";
import Link from "next/link";
import { peoplePath } from "./helpers";
import { AgentStatus, CheckCard, LastActivity, TaskCard, WaitCard } from "./agent-work";
import type { TeamPerson } from "./types";
import { boardRows, groupWaits, idleReason, openTasks } from "./work-summary";
import type { WorkIndex } from "./work-summary";

const WAITS_SHOWN = 6;
const PEOPLE_SHOWN = 6;
const ITEMS_SHOWN = 2;

function ShowMore({ hidden, onClick }: { hidden: number; onClick: () => void }) {
  if (hidden <= 0) return null;
  return (
    <button type="button" className="text-body-xs-medium text-accent-primary hover:underline" onClick={onClick}>
      Show {hidden} more
    </button>
  );
}

function PersonLink({ slug, person, me }: { slug: string; person: TeamPerson; me: string }) {
  return (
    <Link
      className="min-w-0 truncate text-body-sm-medium text-primary hover:underline"
      href={peoplePath(slug, undefined, { user: person.id })}
    >
      {person.id === me ? "You" : person.name}
    </Link>
  );
}

function PersonWork({ slug, person, me }: { slug: string; person: TeamPerson; me: string }) {
  const tasks = openTasks(person);
  const checks = person.checks ?? [];
  const [open, setOpen] = useState(false);
  const limit = open ? Infinity : ITEMS_SHOWN;
  const reason = idleReason(person);
  return (
    <li className="min-w-0 space-y-2 rounded-lg border border-subtle bg-surface-1 p-3">
      <div className="flex items-center justify-between gap-2">
        <PersonLink slug={slug} person={person} me={me} />
        {(person.work?.length ?? 0) > 0 && <AgentStatus person={person} />}
      </div>
      <LastActivity slug={slug} person={person} />
      {reason && <p className="text-body-xs-regular text-secondary">{reason}</p>}
      <ul className="space-y-1">
        {checks.slice(0, limit).map((check) => (
          <li key={`qa:${check.identifier}`}>
            <CheckCard slug={slug} check={check} />
          </li>
        ))}
        {tasks.slice(0, limit).map((task) => (
          <li key={task.id}>
            <TaskCard slug={slug} person={person} task={task} />
          </li>
        ))}
      </ul>
      <ShowMore
        hidden={open ? 0 : Math.max(0, tasks.length - ITEMS_SHOWN) + Math.max(0, checks.length - ITEMS_SHOWN)}
        onClick={() => setOpen(true)}
      />
    </li>
  );
}

export function TeamWorkBoard({ slug, index }: { slug: string; index: WorkIndex }) {
  const [allWaits, setAllWaits] = useState(false);
  const [allPeople, setAllPeople] = useState(false);
  const { waits: actions, busy, idle } = boardRows(index);
  const waits = groupWaits(actions);
  return (
    <section className="flex flex-col gap-3" aria-label="Team work">
      {waits.length > 0 && (
        <>
          <h2 className="text-h6-medium text-primary">Waiting · {waits.length}</h2>
          <ul className="grid gap-2 sm:grid-cols-2">
            {(allWaits ? waits : waits.slice(0, WAITS_SHOWN)).map(({ person, items }) => (
              <li key={`${person.id}:${items[0].id}`} className="min-w-0">
                <WaitCard slug={slug} person={person} items={items} index={index} />
              </li>
            ))}
          </ul>
          <ShowMore hidden={allWaits ? 0 : waits.length - WAITS_SHOWN} onClick={() => setAllWaits(true)} />
        </>
      )}
      <h2 className="text-h6-medium text-primary">Current work</h2>
      {!busy.length && (
        <p className="text-body-sm-regular text-placeholder">No current work in projects you can access.</p>
      )}
      <ul className="grid items-start gap-2 sm:grid-cols-2">
        {(allPeople ? busy : busy.slice(0, PEOPLE_SHOWN)).map((person) => (
          <PersonWork key={person.id} slug={slug} person={person} me={index.me} />
        ))}
      </ul>
      <ShowMore hidden={allPeople ? 0 : busy.length - PEOPLE_SHOWN} onClick={() => setAllPeople(true)} />
      {idle.length > 0 && (
        <details>
          <summary className="cursor-pointer text-body-xs-medium text-secondary">No current work · {idle.length}</summary>
          <ul className="mt-2 space-y-2">
            {idle.map((person) => (
              <li key={person.id}>
                <PersonLink slug={slug} person={person} me={index.me} />
                <p className="text-body-xs-regular text-secondary">{idleReason(person)}</p>
                <LastActivity slug={slug} person={person} />
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
