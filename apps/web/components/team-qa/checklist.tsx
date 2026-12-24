/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useId, useState } from "react";
import {
  ChevronRightOutline,
  TickOutline,
  HistoryOutline,
  MoreHorizontalOutline,
  EditOutline,
} from "@makeplane/propel/icons";
import { useTranslation } from "@plane/i18n";
import { cn } from "@plane/utils";
import { Link } from "@/app/compat/workspace-router";
import { itemPath } from "@/components/team/helpers";
import { CheckActions, EditCheck } from "./check-actions";
import { History, EvidenceEntry } from "./evidence";
import { ActionButton, inputClass, lineClass, linkClass } from "./fields";
import {
  canEditChecks,
  canStart,
  checkActions,
  latestResult,
  revisedSpec,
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
  onContext?: (active: boolean) => void;
};

const statusColors: Record<TestStatus, string> = {
  untested: "bg-surface-2 text-secondary",
  retest: "text-warning-primary",
  claimed: "bg-accent-primary/10 text-accent-primary",
  partial: "bg-warning-subtle text-warning-primary",
  passed: "bg-success-subtle text-success-primary",
  failed: "bg-danger-subtle text-danger-primary",
  blocked: "text-warning-primary",
  exception: "text-secondary",
};

type StepField = "action" | "setup" | "expected";
const iconClass =
  "grid size-7 shrink-0 cursor-pointer place-items-center rounded-md text-secondary hover:bg-layer-3 hover:text-primary focus-visible:outline-2 focus-visible:outline-accent-strong aria-expanded:bg-accent-primary/10 aria-expanded:text-accent-primary motion-safe:transition-colors";

function CheckSteps({ panel, item, editable }: Pick<RowProps, "panel" | "item"> & { editable: boolean }) {
  const { t } = useTranslation();
  const [editing, setEditing] = useState<StepField | null>(null);
  const { expectation, evidence } = expectedSteps(item.expected);
  const result = latestResult(item.records);
  const context = item.records.find((entry) => entry.action === "context");
  const requirements = [
    item.pack === "fresh" && "Download a fresh resource pack.",
    item.pack === "cached" && "Keep the resource pack you already have.",
    item.save === "fresh" && "Start with a fresh save.",
    item.save === "isolated copy" && "Use a separate copy of a save.",
  ]
    .filter(Boolean)
    .join(" ");
  const step = (field: StepField, title: string, value: string) => (
    <div>
      <dt className="flex items-center gap-1 text-body-sm-medium text-primary">
        {title}
        {editable && (
          <button
            type="button"
            aria-label={t("edit") + " " + title}
            title={t("edit") + " " + title}
            className={iconClass}
            aria-expanded={editing === field}
            disabled={panel.busy}
            onClick={() => setEditing(editing === field ? null : field)}
          >
            <EditOutline aria-hidden className="size-3.5" />
          </button>
        )}
      </dt>
      <dd>
        {editing === field && editable ? (
          <form
            className="mt-1 space-y-2"
            onSubmit={async (event) => {
              event.preventDefault();
              const text = String(new FormData(event.currentTarget).get(field) ?? "");
              const spec = revisedSpec(item, field, text);
              if (await panel.send("revise", { check_id: item.id, spec })) setEditing(null);
            }}
          >
            {field === "setup" && requirements && <p>{requirements}</p>}
            <textarea
              aria-label={title}
              className={inputClass}
              name={field}
              defaultValue={item[field]}
              maxLength={field === "setup" ? 1000 : 1200}
              rows={3}
              required={field !== "setup"}
            />
            <p className="text-body-xs-regular">
              Editing creates a new check that requires retesting. Earlier results remain in history.
            </p>
            <div className={lineClass}>
              <ActionButton label={t("save")} primary submit disabled={panel.busy} />
              <ActionButton label={t("cancel")} onClick={() => setEditing(null)} disabled={panel.busy} />
            </div>
          </form>
        ) : (
          value || "—"
        )}
      </dd>
    </div>
  );
  return (
    <dl className="max-w-prose space-y-3 whitespace-pre-wrap text-secondary">
      {(editable || requirements || item.setup) &&
        step("setup", t("team_qa.before"), [requirements, item.setup].filter(Boolean).join(" "))}
      {step("action", t("team_qa.action"), item.action)}
      {step("expected", t("team_qa.expected"), expectation)}
      {evidence && editing !== "expected" && (
        <div>
          <dt className="text-body-sm-medium text-primary">If it goes wrong</dt>
          <dd>{evidence.replace(/^On failure,\s+(.)/i, (_, first: string) => first.toUpperCase())}</dd>
        </div>
      )}
      {item.previous_pass && !result && (
        <div className="space-y-1 border-t border-subtle pt-3">
          <dt className="text-body-sm-medium text-primary">{t("team_qa.previous_pass")}</dt>
          <dd><EvidenceEntry row={item.previous_pass} /></dd>
        </div>
      )}
      {(result || item.bug) && (
        <div className="space-y-1 border-t border-subtle pt-3">
          <dt className="text-body-sm-medium text-primary">{t("team_qa.last_result")}</dt>
          {result && (
            <dd>
              <EvidenceEntry
                row={result}
                label={result.action === "partial" ? t("team_qa.partial") : stateLabels[result.action as TestStatus]}
              />
            </dd>
          )}
          {item.bug && (
            <dd>
              <Link className={linkClass} to={itemPath(panel.workspaceSlug, item.bug.name)}>
                {item.bug.name}
              </Link>
            </dd>
          )}
        </div>
      )}
      {context && (
        <div className="space-y-1">
          <dt className="text-body-sm-medium text-primary">{t("team_qa.latest_context")}</dt>
          <dd>
            <EvidenceEntry row={context} />
          </dd>
        </div>
      )}
    </dl>
  );
}

function CheckRow({ panel, item, number, onStart, onContext }: RowProps) {
  const { t } = useTranslation();
  const [section, setSection] = useState<"lead" | "history" | null>(null);
  const manage = !!onStart && checkActions(panel.review, panel.build, item).manage;
  const mine = ownsCheck(item, panel.review.me) && !!onStart && !panel.build.superseded_at && !panel.build.approved_at;
  const [expanded, setExpanded] = useState(mine);
  const id = useId();
  const toggle = (name: "lead" | "history") => {
    setSection(expanded && section === name ? null : name);
    setExpanded(true);
  };
  const history = t("history") + " (" + item.records.length + ")";
  const assignee =
    (!mine && item.tester) || (!item.tester && item.requested_tester && `Requested from ${item.requested_tester}`);
  return (
    <li className="min-w-0">
      <div
        className={cn(
          "flex items-center gap-0.5 pr-2 motion-safe:transition-colors hover:bg-surface-2",
          expanded && "bg-surface-2"
        )}
      >
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={id}
          onClick={() => setExpanded((open) => !open)}
          className={cn(
            "flex min-w-0 flex-1 cursor-pointer items-center gap-2 py-2.5 pr-1 pl-3 text-left sm:gap-3 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent-strong",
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
              {item.status === "passed" && latestResult(item.records)?.action === "carried" ? t("team_qa.carried") : mine ? "Yours" : item.status === "partial" ? t("team_qa.partial") : stateLabels[item.status]}
            </span>
          </span>
          <ChevronRightOutline
            aria-hidden
            className={cn(
              "size-4 shrink-0 text-secondary motion-safe:transition-transform motion-safe:duration-150",
              expanded && "rotate-90"
            )}
          />
        </button>
        {!!item.records.length && (
          <button
            type="button"
            aria-label={history}
            title={history}
            className={iconClass}
            aria-controls={id}
            aria-expanded={expanded && section === "history"}
            onClick={() => toggle("history")}
          >
            <HistoryOutline aria-hidden className="size-4" />
          </button>
        )}
        {manage && (
          <button
            type="button"
            aria-label={t("team_qa.lead_actions")}
            title={t("team_qa.lead_actions")}
            className={iconClass}
            aria-controls={id}
            aria-expanded={expanded && section === "lead"}
            onClick={() => toggle("lead")}
          >
            <MoreHorizontalOutline aria-hidden className="size-4" />
          </button>
        )}
      </div>
      <div id={id} hidden={!expanded} className="min-w-0 space-y-3 p-3 wrap-anywhere sm:pl-12">
        {section === "history" && (
          <div className="max-h-80 overflow-auto border-b border-subtle">
            <h5 className="text-body-sm-medium">{history}</h5>
            <History inline entries={item.records} />
          </div>
        )}
        <CheckSteps item={item} panel={panel} editable={manage && !["claimed", "failed"].includes(item.status)} />
        {item.status === "partial" && (
          <p className="text-body-xs-medium text-warning-primary">
            {t("team_qa.needs_device", { device: item.platform })}
          </p>
        )}
        {onStart && (
          <CheckActions
            panel={panel}
            item={item}
            onStart={onStart}
            onContext={onContext}
            leadOpen={section === "lead"}
          />
        )}
      </div>
    </li>
  );
}

const filterClass =
  "min-w-0 max-w-full cursor-pointer rounded-md border border-subtle bg-surface-1 px-2 py-1.5 text-body-xs-medium text-primary";

function ManageChecks({ panel, ready }: { panel: Panel; ready: boolean }) {
  const { t } = useTranslation();
  const { review, build, busy, send } = panel;
  const [adding, setAdding] = useState(false);
  if (!review.can_manage || !canEditChecks(review, build)) return null;
  if (adding) return <EditCheck panel={panel} close={() => setAdding(false)} />;
  const resPending = build.prs.some((pr) => pr.role === "res" && pr.ci !== "success");
  return (
    <div className={lineClass}>
      <ActionButton label={t("team_qa.add_check")} onClick={() => setAdding(true)} disabled={busy} />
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
  const { t } = useTranslation();
  const { build, review } = panel;
  // A teammate starting a check can move it out of the current filter while we type.
  const [drafts, setDrafts] = useState<Set<string>>(() => new Set());
  const [filter, setFilter] = useState("all");
  const [device, setDevice] = useState("");
  const { ready, passed } = progress(build.checks);
  const devices = checkDevices(build.checks);
  const selected = devices.includes(device) ? device : "";
  const available = canStart(review, build);
  const rows = build.checks
    .map((item, index) => ({ item, number: index + 1 }))
    .filter(({ item }) => drafts.has(item.id) || matchesCheck(item, filter, selected, review.me, available));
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
                <option value="partial">{t("team_qa.partial")}</option>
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
              className="h-full rounded-full bg-accent-primary motion-safe:transition-[width] motion-safe:duration-300"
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
                  key={item.id}
                  onContext={(active) =>
                    setDrafts((previous) => {
                      if (previous.has(item.id) === active) return previous;
                      const next = new Set(previous);
                      if (active) next.add(item.id);
                      else next.delete(item.id);
                      return next;
                    })
                  }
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
      {canEditChecks(review, build) && (
        <details className="text-body-sm-regular text-secondary">
          <summary className="w-fit cursor-pointer text-accent-primary hover:underline">
            {t("team_qa.unlisted_bug")}
          </summary>
          <p className="mt-1 max-w-prose">
            {t("team_qa.report_help", {
              report: t("team_qa.report_problem"),
              contextLabel: t("team_qa.add_context"),
              add: t("team_qa.add_check"),
            })}
          </p>
        </details>
      )}
    </div>
  );
}
