/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useId, useState } from "react";
import { ChevronRightOutline, TickOutline } from "@makeplane/propel/icons";
import { cn } from "@plane/utils";
import { Link } from "@/app/compat/workspace-router";
import { itemPath } from "@/components/team/helpers";
import { CheckActions, EditCheck } from "./check-actions";
import { History } from "./evidence";
import { ActionButton, lineClass, linkClass } from "./fields";
import {
  canEditChecks,
  canStart,
  checkDevices,
  expectedSteps,
  matchesCheck,
  ownsCheck,
  progress,
  stateLabels,
} from "./helpers";
import type { Panel, TestCase, TestStatus } from "./types";

type RowProps = {
  panel: Panel;
  item: TestCase;
  number: number;
  onStart?: () => void;
};

const statusColors: Record<TestStatus, string> = {
  untested: "bg-surface-2 text-secondary",
  retest: "text-warning-primary",
  claimed: "bg-accent-primary/10 text-accent-primary",
  passed: "bg-success-subtle text-success-primary",
  failed: "bg-danger-subtle text-danger-primary",
  blocked: "text-warning-primary",
  exception: "text-secondary",
};

function CheckSteps({ panel, item }: Pick<RowProps, "panel" | "item">) {
  const { expectation, evidence } = expectedSteps(item.expected);
  const reason = ["failed", "blocked", "exception"].includes(item.status)
    ? item.records.find((entry) => entry.action === item.status)?.details.actual
    : null;
  const requirements = [
    item.pack === "fresh" && "Download a fresh resource pack.",
    item.pack === "cached" && "Keep the resource pack you already have.",
    item.save === "fresh" && "Start with a fresh save.",
    item.save === "isolated copy" && "Use a separate copy of a save.",
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <dl className="max-w-prose space-y-3 whitespace-pre-wrap text-secondary">
      {(requirements || item.setup) && (
        <div>
          <dt className="text-body-sm-medium text-primary">Before you start</dt>
          <dd>{[requirements, item.setup].filter(Boolean).join(" ")}</dd>
        </div>
      )}
      <div>
        <dt className="text-body-sm-medium text-primary">What to do</dt>
        <dd>{item.action}</dd>
      </div>
      <div>
        <dt className="text-body-sm-medium text-primary">What you should see</dt>
        <dd>{expectation}</dd>
      </div>
      {evidence && (
        <div>
          <dt className="text-body-sm-medium text-primary">If it goes wrong</dt>
          <dd>{evidence.replace(/^On failure,\s+(.)/i, (_, first: string) => first.toUpperCase())}</dd>
        </div>
      )}
      {(typeof reason === "string" || item.bug) && (
        <div>
          <dt className="text-body-sm-medium text-primary">Last result</dt>
          {typeof reason === "string" && <dd>{reason}</dd>}
          {item.bug && (
            <dd>
              <Link className={linkClass} to={itemPath(panel.workspaceSlug, item.bug.name)}>
                {item.bug.name}
              </Link>
            </dd>
          )}
        </div>
      )}
    </dl>
  );
}

function CheckRow({ panel, item, number, onStart }: RowProps) {
  const mine = ownsCheck(item, panel.review.me) && !!onStart && !panel.build.superseded_at && !panel.build.approved_at;
  const [expanded, setExpanded] = useState(mine);
  const id = useId();
  const assignee =
    (!mine && item.tester) || (!item.tester && item.requested_tester && `Requested from ${item.requested_tester}`);
  return (
    <li className="min-w-0">
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={id}
        onClick={() => setExpanded((open) => !open)}
        className={cn(
          "flex w-full min-w-0 items-center gap-3 px-3 py-2.5 text-left hover:bg-surface-2 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent-strong",
          expanded && "bg-surface-2"
        )}
      >
        <span
          aria-hidden
          className={cn(
            "grid size-6 shrink-0 place-items-center rounded-full border border-subtle bg-surface-2 text-body-xs-medium tabular-nums text-secondary",
            item.status === "passed" && "bg-success-subtle text-success-primary",
            mine && "bg-accent-primary/10 text-accent-primary"
          )}
        >
          {item.status === "passed" ? <TickOutline className="size-4" /> : number}
        </span>
        <span className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-3 gap-y-1 wrap-anywhere">
          <span className="min-w-0 flex-[1_1_17rem]">
            <span className="block text-body-sm-medium whitespace-pre-wrap text-primary">{item.action}</span>
            <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-body-xs-regular text-secondary">
              <span>
                {item.platform === "Any" ? "Any device" : item.platform} · {item.players}{" "}
                {item.players === 1 ? "player" : "players"}
              </span>
              {assignee && <span>· {assignee}</span>}
            </span>
          </span>
          <span className={cn("rounded-md px-1.5 py-0.5 text-body-xs-medium", statusColors[item.status])}>
            {mine ? "Yours" : stateLabels[item.status]}
          </span>
        </span>
        <ChevronRightOutline aria-hidden className={cn("size-4 shrink-0 text-secondary", expanded && "rotate-90")} />
      </button>
      <div id={id} hidden={!expanded} className="min-w-0 space-y-3 p-3 wrap-anywhere sm:pl-12">
        <CheckSteps item={item} panel={panel} />
        {onStart && <CheckActions panel={panel} item={item} onStart={onStart} />}
        <History entries={item.records} />
      </div>
    </li>
  );
}

const filterClass =
  "min-w-0 max-w-full cursor-pointer rounded-md border border-subtle bg-surface-1 px-2 py-1.5 text-body-xs-medium text-primary";

function ManageChecks({ panel, ready }: { panel: Panel; ready: boolean }) {
  const { review, build, busy, send } = panel;
  const [adding, setAdding] = useState(false);
  if (!review.can_manage || !canEditChecks(review, build)) return null;
  if (adding) return <EditCheck panel={panel} close={() => setAdding(false)} />;
  const resPending = build.prs.some((pr) => pr.role === "res" && pr.ci !== "success");
  return (
    <div className={lineClass}>
      <ActionButton label="Add check" onClick={() => setAdding(true)} disabled={busy} />
      {ready && !build.questions && (
        <ActionButton
          label="Approve testing"
          primary
          onClick={() => void send("approve")}
          disabled={busy || resPending}
        />
      )}
      {ready && resPending && <p>Approval needs a successful resource pack build.</p>}
    </div>
  );
}

export function Checklist({ panel }: { panel: Panel }) {
  const { build, review } = panel;
  const [filter, setFilter] = useState("all");
  const [device, setDevice] = useState("");
  const { ready, passed } = progress(build.checks);
  const devices = checkDevices(build.checks);
  const selected = devices.includes(device) ? device : "";
  const available = canStart(review, build);
  const rows = build.checks
    .map((item, index) => ({ item, number: index + 1 }))
    .filter(({ item }) => matchesCheck(item, filter, selected, review.me, available));
  const reset = () => {
    setDevice("");
    setFilter("all");
  };
  return (
    <div className="min-w-0 space-y-3">
      {build.checks.length > 0 && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="text-body-md-medium text-primary">What to test</h4>
            <div className={lineClass}>
              {devices.length > 0 && (
                <select
                  aria-label="Filter by device"
                  className={filterClass}
                  value={selected}
                  disabled={panel.busy}
                  onChange={(event) => setDevice(event.target.value)}
                >
                  <option value="">All devices</option>
                  {devices.map((platform) => (
                    <option key={platform} value={platform}>
                      {platform}
                    </option>
                  ))}
                </select>
              )}
              <select
                aria-label="Filter checks"
                className={filterClass}
                value={filter}
                disabled={panel.busy}
                onChange={(event) => setFilter(event.target.value)}
              >
                <option value="all">All checks</option>
                <option value="mine">My checks</option>
                <option value="available">Ready to start</option>
                <option value="attention">Needs attention</option>
                <option value="passed">Passed</option>
              </select>
            </div>
          </div>
          <div
            className="h-1 overflow-hidden rounded-full bg-layer-3"
            role="progressbar"
            aria-label="Checks passed"
            aria-valuenow={passed}
            aria-valuemin={0}
            aria-valuemax={build.checks.length}
          >
            <div
              className="h-full rounded-full bg-accent-primary"
              style={{ width: `${(passed / build.checks.length) * 100}%` }}
            />
          </div>
          {rows.length > 0 ? (
            <ol className="divide-y divide-subtle overflow-hidden rounded-lg border border-subtle">
              {rows.map(({ item, number }) => (
                <CheckRow
                  panel={panel}
                  item={item}
                  number={number}
                  key={`${item.id}:${item.status}:${item.tester_id}`}
                  onStart={() => {
                    if (filter !== "all") setFilter("mine");
                  }}
                />
              ))}
            </ol>
          ) : (
            <div className={lineClass}>
              <p role="status" className="text-secondary">
                {filter === "mine" ? "You have no checks in progress here." : "No checks match these filters."}
              </p>
              <ActionButton label="Show all checks" onClick={reset} />
            </div>
          )}
        </>
      )}
      <ManageChecks panel={panel} ready={ready} />
      {!!build.retired.length && (
        <details>
          <summary className="cursor-pointer text-secondary">Replaced checks ({build.retired.length})</summary>
          <ol className="mt-2 divide-y divide-subtle rounded-lg border border-subtle">
            {build.retired.map((item, index) => (
              <CheckRow panel={panel} item={item} number={index + 1} key={item.id} />
            ))}
          </ol>
        </details>
      )}
    </div>
  );
}
