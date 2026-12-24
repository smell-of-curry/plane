/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import type { TeamPerson } from "../team/types";

type BasePerson = Pick<TeamPerson, "id" | "projects" | "automated" | "permissions" | "paused">;
type WorkPerson = BasePerson &
  Pick<TeamPerson, "work" | "waiting" | "checks" | "last_activity" | "idle" | "runs" | "qa" | "questions">;
type Core = { me: string; admin: boolean; people: BasePerson[] };
export type DirectoryWork = Omit<Core, "people"> & { people: WorkPerson[] };

export const workKey = (slug: string) => `/api/workspaces/${slug}/team/index/?view=work`;

// A slow response can belong to an earlier user, role, or project scope.
// Only enrich existing people. A work result must never restore a removed person.
export function withWork<T extends Core>(index: T | undefined, activity?: DirectoryWork): T | undefined {
  if (!index || !activity || index.me !== activity.me || index.admin !== activity.admin) return index;
  const rows = new Map(activity.people.map((row) => [row.id, row]));
  return {
    ...index,
    people: index.people.map((person) => {
      const row = rows.get(person.id);
      if (
        !row ||
        person.automated !== row.automated ||
        person.permissions !== row.permissions ||
        person.paused !== row.paused ||
        person.projects.length !== row.projects.length ||
        person.projects.some((project, i) => project !== row.projects[i])
      )
        return person;
      const { work, waiting, checks, last_activity, idle, runs, qa, questions } = row;
      return { ...person, work, waiting, checks, last_activity, idle, runs, qa, questions };
    }),
  };
}
