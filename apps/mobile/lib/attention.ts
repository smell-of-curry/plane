/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import type { ReviewSummary, Team } from "./contracts";

export type TestingLink = { id: string; project_id: string; identifier: string; title: string };

export function unreadWork(team: Team) {
  return team.requests.filter((request) => !request.read).length + (team.alerts?.length || 0);
}

export function reviewSections(projects: Team["projects"], reviews: ReviewSummary[], links?: TestingLink[]) {
  const allowed = new Set(projects.map((project) => project.id));
  const visible = reviews.filter((review) => allowed.has(review.project_id));
  const byId = new Map(visible.map((review) => [review.id, review]));
  const testing = new Map<string, ReviewSummary>();
  for (const link of links ?? []) {
    if (!allowed.has(link.project_id) || testing.has(link.id)) continue;
    const summary = byId.get(link.id);
    if (summary && summary.project_id !== link.project_id) continue;
    testing.set(link.id, {
      ...link,
      name: link.title,
      pending: summary?.pending ?? 0,
      available: summary?.available ?? true,
      needs_answer: summary?.needs_answer,
      identifier: link.identifier,
    });
  }
  // Earlier servers return just the shared QA list. Keep approvals and active tests reachable there too.
  if (!links) for (const row of visible) if (row.pending > 0) testing.set(row.id, row);
  return {
    testing: [...testing.values()],
    other: visible.filter((row) => !testing.has(row.id)),
  };
}

export function reviewHint(row: ReviewSummary, testing: boolean) {
  const detail = !row.available
    ? "Waiting for preview"
    : row.needs_answer
      ? "Waiting for a lead"
      : row.pending
        ? row.pending + (row.pending === 1 ? " check remaining" : " checks remaining")
        : testing
          ? "Open checklist"
          : "Ready for review";
  return [row.identifier && row.identifier !== row.name && row.identifier, detail].filter(Boolean).join(" · ");
}
