/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useState } from "react";
import type { FormEvent } from "react";
import { AttachmentLink } from "@/components/issues/attachment/preview";
import { getFileURL } from "@plane/utils";
import {
  ActionButton,
  Choices,
  CopyDraft,
  EvidenceField,
  Field,
  formClass,
  gridClass,
  inputClass,
  lineClass,
  linkClass,
} from "./fields";
import { compact, displayDate, fileField, formFields } from "./helpers";
import type { Draft, Panel, Release } from "./types";

const milestones = [
  "merge approved",
  "release approved",
  "deployed",
  "supporter pack",
  "public pack",
  "blog published",
  "announced",
];

function DraftForm({ panel }: { panel: Panel }) {
  const { build, send, files, busy, review } = panel;
  const [selected, setSelected] = useState<Draft | undefined>(build.release ?? undefined);
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = { ...formFields(form), version_at: selected?.updated_at };
    await send("draft", fields, fileField(form, "screenshot_id"));
  };
  return (
    <div className="space-y-3">
      {!build.release && !!review.drafts.length && (
        <Field title="Contribute to a release">
          <select
            className={inputClass}
            value={selected?.version ?? ""}
            onChange={(event) => setSelected(review.drafts.find((draft) => draft.version === event.target.value))}
          >
            <option value="">New release</option>
            {review.drafts.map((draft) => (
              <option key={draft.version}>{draft.version}</option>
            ))}
          </select>
        </Field>
      )}
      <form className={formClass} onSubmit={submit} key={selected?.version ?? ""}>
        <div className={gridClass}>
          <Field title="Version">
            <input
              className={inputClass}
              name="version"
              maxLength={80}
              defaultValue={selected?.version}
              readOnly={!!selected}
              required
            />
          </Field>
          <Field title="Target">
            <input className={inputClass} name="target" maxLength={200} defaultValue={selected?.target} required />
          </Field>
          <Field title="Last deployed version">
            <input className={inputClass} name="baseline" maxLength={400} defaultValue={selected?.baseline} required />
          </Field>
        </div>
        <Field title="What players will notice in this feature">
          <textarea
            className={inputClass}
            name="change"
            required
            maxLength={2000}
            defaultValue={build.change}
            rows={3}
          />
        </Field>
        <Field title="Known issues for this feature">
          <textarea className={inputClass} name="risks" maxLength={2000} defaultValue={build.risks} rows={2} />
        </Field>
        <EvidenceField files={files} selected={build.screenshot?.id} image />
        <Field title="Internal release notes">
          <textarea className={inputClass} name="notes" maxLength={4000} defaultValue={selected?.notes} rows={2} />
        </Field>
        <Field title="Public Updates blog URL">
          <input type="url" name="blog_url" className={inputClass} maxLength={400} defaultValue={selected?.blog_url} />
        </Field>
        {selected?.replace_id && (
          <label className={lineClass}>
            <input type="checkbox" name="replace_id" required value={selected.replace_id} />
            Replace the superseded build and request a new release decision.
          </label>
        )}
        <ActionButton label="Save release draft" primary submit disabled={busy} />
      </form>
    </div>
  );
}

function Milestones({ panel, release }: { panel: Panel; release: Release }) {
  const [version] = useState(release.updated_at);
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const { milestone, detail } = formFields(form);
    if (await panel.send(String(milestone), { detail, version_at: version })) form.reset();
  };
  return (
    <div className="space-y-2">
      <h5 className="text-body-sm-medium text-primary">Release evidence</h5>
      {release.milestones.length === 0 && <p>No recorded decisions or deployments.</p>}
      {release.milestones.map((entry) => (
        <p key={entry.action + entry.at} className="whitespace-pre-wrap">
          <strong>{entry.action}</strong> · {entry.by} · {displayDate(entry.at)}
          {!entry.current && " · previous draft"}
          <br />
          {entry.detail}
        </p>
      ))}
      {panel.review.can_release && !panel.build.superseded_at && (
        <form className={formClass} onSubmit={submit}>
          <Choices label="Record a completed step" name="milestone" options={milestones} />
          <Field title="Evidence and verified target">
            <textarea name="detail" maxLength={1000} className={inputClass} required rows={2} />
          </Field>
          <ActionButton label="Record evidence" submit disabled={panel.busy} />
        </form>
      )}
    </div>
  );
}

function DraftReview({ release }: { release: Release }) {
  return (
    <div className="space-y-3">
      <p>
        {release.target} · {release.baseline} → {release.version}
      </p>
      <ul className="divide-y divide-subtle">
        {release.changes.map((change) => (
          <li key={change.id} className="space-y-1 py-2">
            <p className="text-body-sm-medium text-primary">{change.feature}</p>
            <p className="whitespace-pre-wrap">{change.change}</p>
            <p className="text-body-xs-regular">
              QA approved {displayDate(change.approved)} · {change.exceptions} exceptions
              {change.superseded && " · superseded"}
            </p>
            <p className="text-body-xs-regular">
              BEH {compact(change.beh)} · RES {compact(change.res)}
            </p>
            {change.risks && <p className="whitespace-pre-wrap">Known issues · {change.risks}</p>}
            {change.screenshot ? (
              <AttachmentLink
                name="Gameplay screenshot"
                href={getFileURL(change.screenshot)}
                kind="image"
                className={linkClass}
              />
            ) : (
              <p>Gameplay screenshot needed</p>
            )}
            <div className={lineClass}>
              {change.prs.map((pr) => (
                <a key={pr.url} href={pr.url} className={linkClass} target="_blank" rel="noreferrer" title={pr.head}>
                  {pr.repo} #{pr.number} · {compact(pr.head)}
                </a>
              ))}
            </div>
          </li>
        ))}
      </ul>
      <p>
        Confirm changes across repositories since {release.baseline}. Check version fields, changelog entries and
        screenshots before launch.
      </p>
      <CopyDraft text={release.blog} title="Updates blog draft" />
      <CopyDraft text={release.staff} title="Staff QA checklist" />
      {!release.blog_url && <p>Add the public blog link before sharing the announcement.</p>}
      {release.discord_units > 4000 && <p>Shorten this draft to fit the 4,000 character Nitro limit.</p>}
      <CopyDraft text={release.discord} title={`Discord Nitro draft · ${release.discord_units}/4000`} />
    </div>
  );
}

export function ReleasePreparation({ panel }: { panel: Panel }) {
  const { build, review } = panel;
  const { release } = build;
  if (!build.approved_at || (!release && !review.can_release)) return null;
  return (
    <details className="space-y-3 rounded-lg border border-subtle p-3 text-secondary">
      <summary className="cursor-pointer text-body-sm-medium text-primary">
        {release ? `Release draft · ${release.version}` : "Prepare a release"}
      </summary>
      <p>
        Saving drafts or evidence here leaves deployment, pack distribution and public announcements under human
        control.
      </p>
      {release && <DraftReview release={release} />}
      {review.can_release && !build.superseded_at && (
        <details className="space-y-2" open={!release}>
          <summary className="cursor-pointer text-primary">{release ? "Edit draft" : "Choose a release"}</summary>
          <DraftForm panel={panel} key={release?.updated_at ?? "new"} />
        </details>
      )}
      {release && <Milestones panel={panel} release={release} key={release.updated_at} />}
    </details>
  );
}
