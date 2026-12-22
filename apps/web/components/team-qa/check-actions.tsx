/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useState } from "react";
import type { FormEvent } from "react";
import { setToast } from "@plane/blocks/toast";
import { ActionButton, Choices, EvidenceField, Field, formClass, gridClass, inputClass, lineClass } from "./fields";
import { checkActions, fileField, formFields } from "./helpers";
import type { Panel, TestCase } from "./types";

type Mode = "passed" | "failed" | "blocked" | "exception" | "retest" | "late report";
const titles: Record<Mode, string> = {
  passed: "Save pass",
  failed: "Send problem report",
  blocked: "Save as blocked",
  exception: "Accept exception",
  retest: "Request retest",
  "late report": "Add historical evidence",
};

const resultLabels: Record<Mode, string> = {
  passed: "Notes (optional)",
  failed: "What happened?",
  blocked: "What stopped you?",
  exception: "Reason for this decision",
  retest: "Reason for this decision",
  "late report": "What happened?",
};

const savedMessages: Record<Mode, string> = {
  passed: "Pass saved",
  failed: "Problem reported",
  blocked: "Check marked as blocked",
  exception: "Exception recorded",
  retest: "Retest requested",
  "late report": "Evidence saved to the earlier preview",
};

function DeviceFields({ item, client }: { item: TestCase; client: boolean }) {
  const device = client ? "Device" : "Device (optional)";
  const version = client ? "Minecraft version" : "Minecraft version (optional)";
  return (
    <div className={gridClass}>
      <Field title={device}>
        <input
          aria-label={device}
          className={inputClass}
          name="device"
          required={client}
          maxLength={150}
          placeholder={item.platform === "Any" ? "Your device" : item.platform}
        />
      </Field>
      <Field title={version}>
        <input
          aria-label={version}
          className={inputClass}
          name="client_version"
          required={client}
          maxLength={60}
          placeholder="On the Minecraft home screen"
        />
      </Field>
    </div>
  );
}

function BugFields({ review, item }: { review: Panel["review"]; item: TestCase }) {
  return (
    <div className="space-y-2">
      <p className="text-body-xs-regular text-secondary">
        Sending a report links or creates a bug and can reopen the work for a fix.
      </p>
      <details>
        <summary className="cursor-pointer text-accent-primary">
          {review.can_manage && review.targets.length
            ? "Choose an existing bug or work item"
            : "Choose an existing bug"}
        </summary>
        <div className={gridClass}>
          <Field title="Existing bug (optional)">
            <input
              className={inputClass}
              aria-label="Existing bug (optional)"
              name="bug_identifier"
              placeholder={item.bug?.name ?? "Leave blank to create a bug"}
              maxLength={80}
            />
          </Field>
          {review.can_manage && !!review.targets.length && (
            <Field title="Reopen work item">
              <select className={inputClass} aria-label="Reopen work item" name="target_id">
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
      </details>
    </div>
  );
}

function ResultForm({ panel, item, mode, close }: { panel: Panel; item: TestCase; mode: Mode; close: () => void }) {
  const { review, send, files, busy } = panel;
  const client = mode === "passed" || mode === "failed";
  const outcome = client || mode === "late report" || mode === "blocked";
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = { ...formFields(form), check_id: item.id };
    if (await send(mode, fields, fileField(form, "evidence_id"))) {
      setToast({ type: "success", title: savedMessages[mode] });
      close();
    }
  };
  return (
    <form onSubmit={submit} className={formClass}>
      <h5 className="text-body-sm-medium text-primary">
        {titles[mode]} · {panel.build.server}
      </h5>

      {outcome && <DeviceFields item={item} client={client} />}
      <Field title={resultLabels[mode]}>
        <textarea
          aria-label={resultLabels[mode]}
          className={inputClass}
          name="actual"
          required={mode !== "passed"}
          maxLength={3000}
          rows={3}
        />
      </Field>
      {outcome && (
        <details className="space-y-2">
          <summary className="cursor-pointer text-accent-primary">Add a screenshot, clip or more details</summary>
          <Field title="Context (optional)">
            <input
              className={inputClass}
              aria-label="Context (optional)"
              name="context"
              placeholder="When it happened, steps to reproduce, other players"
              maxLength={500}
            />
          </Field>
          <EvidenceField files={files} />
          <p className="text-body-xs-regular text-secondary">
            Hide personal details in clips and screenshots. Uploaded files appear on this Review.
          </p>
        </details>
      )}

      {mode === "failed" && <BugFields item={item} review={review} />}
      {mode === "late report" && <p>Evidence stays with this build. Current coverage will stay unchanged.</p>}
      <div className={lineClass}>
        <ActionButton submit primary disabled={busy} label={titles[mode]} />
        <ActionButton label="Cancel" disabled={busy} onClick={close} />
      </div>
    </form>
  );
}

export function EditCheck({ panel, item, close }: { panel: Panel; item?: TestCase; close: () => void }) {
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const spec = formFields(event.currentTarget);
    if (await panel.send(item ? "revise" : "add", { check_id: item?.id, spec })) close();
  };
  return (
    <form className={formClass} onSubmit={submit}>
      <Field title="What to do">
        <textarea
          aria-label="What to do"
          name="action"
          className={inputClass}
          maxLength={1200}
          rows={2}
          defaultValue={item?.action}
          required
        />
      </Field>
      <Field title="Setup">
        <textarea
          aria-label="Setup"
          name="setup"
          className={inputClass}
          maxLength={1000}
          rows={2}
          defaultValue={item?.setup}
        />
      </Field>
      <Field title="Expected result">
        <textarea
          aria-label="Expected result"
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
            aria-label="Players needed"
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

type ActionMode = Mode | "edit";
type ActionProps = { panel: Panel; item: TestCase; onStart: () => void };

function LeadActions({ item, busy, choose }: { item: TestCase; busy: boolean; choose: (mode: ActionMode) => void }) {
  return (
    <details>
      <summary className="cursor-pointer text-body-xs-medium text-secondary hover:text-primary">Lead actions</summary>
      <div className="mt-2 flex flex-wrap gap-2">
        {!["claimed", "failed"].includes(item.status) && (
          <ActionButton label="Edit check" onClick={() => choose("edit")} disabled={busy} />
        )}
        {!["passed", "exception"].includes(item.status) && (
          <ActionButton label="Accept exception" onClick={() => choose("exception")} disabled={busy} />
        )}
        {["passed", "blocked", "exception"].includes(item.status) && (
          <ActionButton label="Request retest" onClick={() => choose("retest")} disabled={busy} />
        )}
      </div>
    </details>
  );
}

export function CheckActions({ panel, item, onStart }: ActionProps) {
  const { build, review, send, busy } = panel;
  const [mode, setMode] = useState<ActionMode | null>(null);
  const choices = checkActions(review, build, item);
  const choose = (choice: ActionMode) => setMode(choice);
  const close = () => setMode(null);
  const start = async () => {
    if (await send("claim", { check_id: item.id })) onStart();
  };
  if (!review.can_test) return null;
  if (mode === "edit" && choices.manage) return <EditCheck panel={panel} item={item} close={close} />;
  if (mode && mode !== "edit" && canSubmit(mode, choices))
    return <ResultForm key={mode} panel={panel} item={item} mode={mode} close={close} />;
  return (
    <>
      <div className={lineClass}>
        {choices.start && <ActionButton label="Start check" onClick={() => void start()} primary disabled={busy} />}
        {choices.record && (
          <>
            <ActionButton label="Pass" primary onClick={() => choose("passed")} disabled={busy} />
            <ActionButton label="Report a problem" onClick={() => choose("failed")} disabled={busy} />
            <ActionButton label="Can’t test" onClick={() => choose("blocked")} disabled={busy} />
          </>
        )}
        {choices.release && (
          <ActionButton
            label="Release check"
            onClick={() => void send("release", { check_id: item.id })}
            disabled={busy}
          />
        )}
        {choices.history && (
          <ActionButton label="Add historical evidence" onClick={() => choose("late report")} disabled={busy} />
        )}
      </div>
      {choices.manage && <LeadActions item={item} choose={choose} busy={busy} />}
    </>
  );
}

function canSubmit(mode: Mode, choices: ReturnType<typeof checkActions>) {
  if (mode === "late report") return choices.history;
  if (mode === "exception" || mode === "retest") return choices.manage;
  return choices.record;
}
