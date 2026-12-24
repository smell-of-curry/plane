/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import type { Issue, IssuePage } from "./contracts";
import { isId } from "./logic.ts";

// App-session cycle payloads from CycleViewSet and CycleArchiveUnarchiveEndpoint.
export type Cycle = {
  id: string;
  name: string;
  status: string;
  project_id?: string;
  start_date?: string | null;
  end_date?: string | null;
  total_issues?: number;
  completed_issues?: number;
  archived_at?: string | null;
};

export type CycleChange =
  | { kind: "none" }
  | { kind: "set"; cycle: string }
  | { kind: "clear"; cycle: string }
  | { kind: "blocked" };

export const cyclesPath = (root: string) => root + "cycles/";
export const archivedCyclesPath = (root: string) => root + "archived-cycles/";
export const cyclePath = (root: string, cycle: string) => root + "cycles/" + encodeURIComponent(cycle) + "/";
export const archivedCyclePath = (root: string, cycle: string) =>
  root + "archived-cycles/" + encodeURIComponent(cycle) + "/";
export const cycleIssuesPath = (root: string, cycle: string, query = "") =>
  root + "cycles/" + encodeURIComponent(cycle) + "/cycle-issues/" + (query ? "?" + query : "");
export const cycleIssuePath = (root: string, cycle: string, issue: string) =>
  root + "cycles/" + encodeURIComponent(cycle) + "/cycle-issues/" + encodeURIComponent(issue) + "/";
export const cycleAssignBody = (issue: string) => ({ issues: [issue] });
export const cyclesRoute = (project: string, cycle?: string) =>
  isId(project) ? "/cycles?project=" + project + (cycle && isId(cycle) ? "&cycle=" + cycle : "") : "/projects";

const STATUS_LABEL: Record<string, string> = {
  CURRENT: "Active cycle",
  UPCOMING: "Upcoming cycle",
  COMPLETED: "Completed cycle",
  DRAFT: "Draft",
};

function text(value: unknown) {
  return typeof value === "string" ? value : "";
}
function count(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
function stamp(value: unknown) {
  return typeof value === "string" && value ? value : value === null ? null : undefined;
}

export function readCycle(data: unknown, project?: string, cycle?: string): Cycle | undefined {
  if (!data || typeof data !== "object") return undefined;
  const row = data as Record<string, unknown>;
  if (!isId(row.id) || typeof row.name !== "string" || !row.name.trim()) return undefined;
  if (cycle && row.id !== cycle) return undefined;
  if (project && row.project_id != null && row.project_id !== project) return undefined;
  return {
    id: row.id,
    name: row.name,
    status: text(row.status).toUpperCase() || "DRAFT",
    project_id: typeof row.project_id === "string" ? row.project_id : undefined,
    start_date: stamp(row.start_date),
    end_date: stamp(row.end_date),
    total_issues: count(row.total_issues),
    completed_issues: count(row.completed_issues),
    archived_at: stamp(row.archived_at) ?? (row.archived_at === null ? null : undefined),
  };
}

export function readCycles(data: unknown, project?: string): Cycle[] | undefined {
  if (!Array.isArray(data)) return undefined;
  const seen = new Set<string>();
  const cycles: Cycle[] = [];
  for (const entry of data) {
    const cycle = readCycle(entry, project);
    if (!cycle || seen.has(cycle.id)) continue;
    seen.add(cycle.id);
    cycles.push(cycle);
  }
  return cycles;
}

export function mergeCycles(active: Cycle[] | undefined, archived: Cycle[] | undefined) {
  if (!active || !archived) return undefined;
  const seen = new Set(active.map((cycle) => cycle.id));
  return [...active, ...archived.filter((cycle) => !seen.has(cycle.id))];
}

export function cycleArchived(cycle: Cycle) {
  return !!cycle.archived_at;
}
export function cycleCompleted(cycle: Cycle) {
  return cycle.status === "COMPLETED";
}
export function cycleAssignable(cycle: Cycle) {
  return !cycleArchived(cycle) && !cycleCompleted(cycle);
}

export function cycleSummary(cycle: Cycle) {
  const status = cycleArchived(cycle) ? "Archived" : STATUS_LABEL[cycle.status] || cycle.status;
  const total = cycle.total_issues;
  if (total === undefined) return status;
  if (!total) return status + " · No work items";
  if (cycle.completed_issues === undefined)
    return status + " · " + total + (total === 1 ? " work item" : " work items");
  return status + " · " + cycle.completed_issues + " of " + total + " complete";
}

export function issueCycleId(item: unknown) {
  if (!item || typeof item !== "object") return "";
  const id = (item as { cycle_id?: unknown }).cycle_id;
  return typeof id === "string" && isId(id) ? id : "";
}

export function cycleChoices(cycles: Cycle[], current = "") {
  const choices: { id: string; name: string; detail?: string }[] = [{ id: "", name: "No cycle" }];
  for (const cycle of cycles) {
    if (cycle.id === current || cycleAssignable(cycle))
      choices.push({
        id: cycle.id,
        name: cycle.name,
        detail: cycleArchived(cycle) ? "Archived" : cycleCompleted(cycle) ? "Completed cycle" : undefined,
      });
  }
  if (current && !choices.some((choice) => choice.id === current))
    choices.push({ id: current, name: "Current cycle" });
  return choices;
}

export function planCycleChange(current: string, next: string, cycles: Cycle[] | undefined): CycleChange {
  if (next === current) return { kind: "none" };
  if (!next) return current ? { kind: "clear", cycle: current } : { kind: "none" };
  if (!isId(next) || !cycles) return { kind: "blocked" };
  const destination = cycles.find((cycle) => cycle.id === next);
  if (!destination || !cycleAssignable(destination)) return { kind: "blocked" };
  return { kind: "set", cycle: next };
}

export function readIssuePage(data: unknown, project: string, cycle: string): IssuePage | undefined {
  if (!data || typeof data !== "object") return undefined;
  const page = data as Record<string, unknown>;
  if (!Array.isArray(page.results) || typeof page.next_page_results !== "boolean") return undefined;
  const results: Issue[] = [];
  for (const entry of page.results) {
    if (!entry || typeof entry !== "object") continue;
    const issue = entry as Issue & { cycle_id?: unknown };
    if (!isId(issue.id) || typeof issue.name !== "string") continue;
    if (issue.project_id && issue.project_id !== project) continue;
    if (issue.cycle_id != null && issue.cycle_id !== cycle) continue;
    results.push(issue);
  }
  return {
    results,
    next_page_results: page.next_page_results,
    next_cursor: typeof page.next_cursor === "string" ? page.next_cursor : "",
  };
}

export function matchCycles(cycles: Cycle[], query: string) {
  const needle = query.trim().toLowerCase();
  return needle ? cycles.filter((cycle) => cycle.name.toLowerCase().includes(needle)) : cycles;
}
