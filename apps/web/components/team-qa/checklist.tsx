/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useState } from "react";
import type { FormEvent } from "react";
import { Link } from "@/app/compat/workspace-router";
import { itemPath } from "@/components/team/helpers";
import { History } from "./evidence";
import {
  ActionButton,
  Choices,
  EvidenceField,
  Field,
  formClass,
  gridClass,
  inputClass,
  lineClass,
  linkClass,
} from "./fields";
import { fileField, formFields, progress, selectable, stateLabels } from "./helpers";
import type { Panel, TestCase } from "./types";

type Mode = "passed" | "failed" | "blocked" | "exception" | "retest" | "late report";
const titles: Record<Mode, string> = {
  passed: "Record pass",
  failed: "Record failure",
  blocked: "Mark blocked",
  exception: "Accept exception",
  retest: "Request retest",
  "late report": "Add historical evidence",
};

function ResultForm({ panel, item, mode, close }: { panel: Panel; item: TestCase; mode: Mode; close: () => void }) {
  const { review, send, files, busy } = panel;
  const client = mode === "passed" || mode === "failed";
  const outcome = client || mode === "late report" || mode === "blocked";
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = { ...formFields(form), check_id: item.id };
    if (await send(mode, fields, fileField(form, "evidence_id"))) close();
  };
  return (
    <form onSubmit={submit} className={formClass}>
      <h5 className="text-body-sm-medium text-primary">
        {titles[mode]} · {panel.build.server}
      </h5>
      {outcome && (
        <div className={gridClass}>
          <Field title="Device">
            <input className={inputClass} name="device" required={client} maxLength={150} placeholder={item.platform} />
          </Field>
          <Field title="Minecraft version">
            <input className={inputClass} name="client_version" required={client} maxLength={60} />
          </Field>
        </div>
      )}
      <Field title={outcome ? (mode === "passed" ? "Notes (optional)" : "What happened?") : "Reason for this decision"}>
        <textarea className={inputClass} name="actual" required={mode !== "passed"} maxLength={3000} rows={3} />
      </Field>
      {outcome && (
        <>
          <Field title="Context (optional)">
            <input
              className={inputClass}
              name="context"
              placeholder="When it happened, steps to reproduce, other players"
              maxLength={500}
            />
          </Field>
          <EvidenceField files={files} />
          <p className="text-body-xs-regular text-secondary">
            Hide personal details in clips and screenshots. Uploaded files appear on this Review.
          </p>
        </>
      )}
      {mode === "failed" && (
        <div className={gridClass}>
          <Field title="Existing bug (optional)">
            <input
              className={inputClass}
              name="bug_identifier"
              placeholder={item.bug?.name ?? "Leave blank to create a bug"}
              maxLength={80}
            />
          </Field>
          {review.can_manage && !!review.targets.length && (
            <Field title="Reopen work item">
              <select className={inputClass} name="target_id">
                <option value="">Match {item.target} automatically</option>
                {review.targets.map((row) => (
                  <option value={row.id} key={row.id}>
                    {row.name}
                  </option>
                ))}
              </select>
            </Field>
          )}
        </div>
      )}
      {mode === "late report" && <p>Evidence stays with this build. Current coverage will stay unchanged.</p>}
      <div className={lineClass}>
        <ActionButton submit primary disabled={busy} label={titles[mode]} />
        <ActionButton label="Cancel" disabled={busy} onClick={close} />
      </div>
    </form>
  );
}

function EditCheck({ panel, item, close }: { panel: Panel; item?: TestCase; close: () => void }) {
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const spec = formFields(event.currentTarget);
    if (await panel.send(item ? "revise" : "add", { check_id: item?.id, spec })) close();
  };
  return (
    <form className={formClass} onSubmit={submit}>
      <Field title="What to do">
        <textarea name="action" className={inputClass} maxLength={1200} rows={2} defaultValue={item?.action} required />
      </Field>
      <Field title="Setup">
        <textarea name="setup" className={inputClass} maxLength={1000} rows={2} defaultValue={item?.setup} />
      </Field>
      <Field title="Expected result">
        <textarea
          name="expected"
          className={inputClass}
          maxLength={1200}
          rows={2}
          defaultValue={item?.expected}
          required
        />
      </Field>
      <div className={gridClass}>
        <Choices
          label="Device"
          name="platform"
          options={["Any", "PC", "Mobile", "Xbox", "PlayStation", "Nintendo Switch"]}
          value={item?.platform}
        />
        <Field title="Players needed">
          <input
            type="number"
            className={inputClass}
            name="players"
            min={1}
            max={8}
            required
            defaultValue={item?.players ?? 1}
          />
        </Field>
        <Choices label="Resource pack" name="pack" options={["either", "fresh", "cached"]} value={item?.pack} />
        <Choices label="Save" name="save" options={["either", "fresh", "isolated copy"]} value={item?.save} />
        <Choices
          label="Responsible step"
          name="target"
          options={["coding", "assets", "modeling", "res-integration", "planning", "investigation"]}
          value={item?.target}
        />
      </div>
      {item && <p>Editing creates a new check that requires retesting. Earlier results remain in history.</p>}
      <div className={lineClass}>
        <ActionButton label={item ? "Save revision" : "Add check"} primary submit disabled={panel.busy} />
        <ActionButton label="Cancel" onClick={close} disabled={panel.busy} />
      </div>
    </form>
  );
}

function CheckRow({ panel, item, retired = false }: { panel: Panel; item: TestCase; retired?: boolean }) {
  const { build, review, send, busy } = panel;
  const [mode, setMode] = useState<Mode | "edit" | null>(null);
  const mine = item.status === "claimed" && item.tester_id === review.me;
  const editable = !retired && !build.approved_at && !build.superseded_at;
  const open = editable && build.available && review.can_test;
  const claimable = !build.questions && selectable(item.status);
  const claim = () => void send("claim", { check_id: item.id });
  const toggle = (choice: Mode | "edit") => setMode(mode === choice ? null : choice);
  const close = () => setMode(null);
  const late = !retired && review.can_test && !!(build.superseded_at || build.approved_at);
  const reason =
    item.status === "failed" || item.status === "blocked" || item.status === "exception"
      ? item.records.find((entry) => entry.action === item.status)?.details.actual
      : null;
  return (
    <li className="space-y-2 py-3">
      <div className="flex items-start gap-3">
        <input
          type="checkbox"
          className="mt-0.5 size-4 shrink-0 cursor-pointer accent-current disabled:cursor-default"
          checked={item.status === "passed"}
          disabled={busy || !open || (!mine && !claimable)}
          aria-label={`${mine ? "Record pass for" : claimable ? "Claim" : stateLabels[item.status]} ${item.action}`}
          onChange={() => (mine ? toggle("passed") : claim())}
        />
        <div className="min-w-0 flex-1 space-y-1">
          <div className={lineClass}>
            <span className="text-body-xs-medium text-primary">{stateLabels[item.status]}</span>
            {item.tester && <span className="text-body-xs-regular text-secondary">{item.tester}</span>}
            {!item.tester && item.requested_tester && <span>Requested from {item.requested_tester}</span>}
            {item.bug && (
              <Link className={linkClass} to={itemPath(panel.workspaceSlug, item.bug.name)}>
                {item.bug.name}
              </Link>
            )}
          </div>
          <p className="text-body-sm-medium whitespace-pre-wrap text-primary">{item.action}</p>
          <p className="text-body-xs-regular text-secondary">
            {item.platform === "Any" ? "Any device" : item.platform} · {item.players}{" "}
            {item.players === 1 ? "player" : "players"}
            {item.pack !== "either" && ` · ${item.pack} pack`}
            {item.save !== "either" && ` · ${item.save} save`}
          </p>
          {item.setup && (
            <p className="whitespace-pre-wrap text-secondary">
              <strong>Setup </strong>
              {item.setup}
            </p>
          )}
          <p className="whitespace-pre-wrap text-secondary">
            <strong>Expect </strong>
            {item.expected}
          </p>
          {typeof reason === "string" && <p className="whitespace-pre-wrap text-primary">{reason}</p>}
          <History entries={item.records} />
        </div>
      </div>
      <div className={lineClass}>
        {open && claimable && <ActionButton label="Claim" onClick={claim} primary disabled={busy} />}
        {open && mine && (
          <>
            <ActionButton label="Pass" primary onClick={() => toggle("passed")} disabled={busy} />
            <ActionButton label="Fail" onClick={() => toggle("failed")} disabled={busy} />
            <ActionButton label="Blocked" onClick={() => toggle("blocked")} disabled={busy} />
          </>
        )}
        {editable && item.status === "claimed" && (mine || review.can_manage) && review.can_test && (
          <ActionButton
            label="Release claim"
            onClick={() => void send("release", { check_id: item.id })}
            disabled={busy}
          />
        )}
        {open && review.can_manage && (
          <>
            {!["claimed", "failed"].includes(item.status) && (
              <ActionButton label="Edit" onClick={() => toggle("edit")} disabled={busy} />
            )}
            {!["passed", "exception"].includes(item.status) && (
              <ActionButton label="Accept exception" onClick={() => toggle("exception")} disabled={busy} />
            )}
            {["passed", "blocked", "exception"].includes(item.status) && (
              <ActionButton label="Retest" onClick={() => toggle("retest")} disabled={busy} />
            )}
          </>
        )}
        {late && <ActionButton label="Add historical evidence" onClick={() => toggle("late report")} disabled={busy} />}
      </div>
      {open && mode === "edit" && review.can_manage && <EditCheck panel={panel} item={item} close={close} />}
      {mode && mode !== "edit" && (mode === "late report" ? late : open) && (
        <ResultForm key={mode} panel={panel} item={item} mode={mode} close={close} />
      )}
    </li>
  );
}

export function Checklist({ panel }: { panel: Panel }) {
  const { build, review, busy, send } = panel;
  const [adding, setAdding] = useState(false);
  const [filter, setFilter] = useState("all");
  const { passed, excepted, ready } = progress(build.checks);
  const resPending = build.prs.some((pr) => pr.role === "res" && pr.ci !== "success");
  const canManage = review.can_manage && build.available && !build.approved_at && !build.superseded_at;
  const rows = build.checks.filter(
    (row) =>
      filter === "all" ||
      (filter === "mine" && row.status === "claimed" && row.tester_id === review.me) ||
      (filter === "available" && selectable(row.status)) ||
      (filter === "attention" && ["failed", "blocked", "retest"].includes(row.status))
  );
  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-body-sm-medium text-primary">
          Retail clients · {passed} of {build.checks.length} passed{excepted > 0 && ` · ${excepted} exceptions`}
        </p>
        {!!build.checks.length && (
          <select
            aria-label="Filter retail checks"
            className="rounded-md border border-subtle bg-surface-1 p-1"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
          >
            <option value="all">All checks</option>
            <option value="mine">Claimed by me</option>
            <option value="available">Available</option>
            <option value="attention">Needs attention</option>
          </select>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 py-1 text-body-xs-regular text-secondary">
        {Object.entries(stateLabels).map(([status, label]) => {
          const count = review.summary[status as TestCase["status"]];
          return count ? (
            <span key={status}>
              {label} {count}
            </span>
          ) : null;
        })}
      </div>
      {!build.checks.length && (
        <p className="py-2 text-secondary">
          {build.prepared_at
            ? "A lead needs to add the missing checks."
            : "Waiting for the QA checklist. A lead can add checks manually."}
        </p>
      )}
      {!!build.checks.length && !rows.length && <p className="py-2 text-secondary">No checks match this filter.</p>}
      <ul className="divide-y divide-subtle">
        {rows.map((item) => (
          <CheckRow panel={panel} item={item} key={`${item.id}:${item.status}:${item.tester_id}`} />
        ))}
      </ul>
      {canManage && (
        <div className="space-y-2">
          {adding ? (
            <EditCheck panel={panel} close={() => setAdding(false)} />
          ) : (
            <div className={lineClass}>
              <ActionButton label="Add check" onClick={() => setAdding(true)} disabled={busy} />
              {ready && !build.questions && (
                <ActionButton
                  label="Approve retail QA"
                  primary
                  onClick={() => void send("approve")}
                  disabled={busy || resPending}
                />
              )}
              {ready && resPending && <p>Wait for the linked RES revision to pass CI.</p>}
            </div>
          )}
        </div>
      )}
      {!!build.retired.length && (
        <details className="mt-3">
          <summary className="cursor-pointer text-secondary">Replaced checks ({build.retired.length})</summary>
          <ul>
            {build.retired.map((item) => (
              <CheckRow panel={panel} item={item} key={item.id} retired />
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
