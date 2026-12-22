/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useState } from "react";
import { observer } from "mobx-react";
import { Link } from "@/app/compat/workspace-router";
import useSWR, { mutate as revalidate } from "swr";
import { EntityDetailWidgetSection } from "@plane/blocks/entity-detail";
import { setToast } from "@plane/blocks/toast";
import { itemPath } from "@/components/team/helpers";
import { useIssueDetail } from "@/hooks/store/use-issue-detail";
import { useUser } from "@/hooks/store/user";
import { Checklist } from "./checklist";
import { qaClient, qaPath, useReviewRefresh } from "./client";
import { History, Preview, Pulls } from "./evidence";
import { ActionButton, CopyDraft, Field, formClass, inputClass, lineClass, linkClass } from "./fields";
import { answerForTesters, compact, displayDate, errorMessage, formFields } from "./helpers";
import { ReleasePreparation } from "./release";
import type { Operation, Panel, Related, ReviewProps } from "./types";

function LinkedEvidence({ related, slug }: Related & { slug: string }) {
  if (!related.length) return null;
  return (
    <div className="space-y-2 text-body-sm-regular text-secondary">
      {related.map((item) => (
        <details key={item.id} className="space-y-2">
          <summary className="cursor-pointer text-body-sm-medium text-primary">Development · {item.name}</summary>
          <Pulls prs={item.prs} />
          <p>{item.reason || item.join}</p>
          <Link className={linkClass} to={itemPath(slug, item.identifier)}>
            Open Review and QA
          </Link>
        </details>
      ))}
    </div>
  );
}

function BuildPanel({ panel }: { panel: Panel }) {
  const { build, review, busy, send } = panel;
  const decision = answerForTesters(build.records);
  return (
    <>
      <Preview build={build} slug={panel.workspaceSlug} issueId={review.issue_id} />
      {build.change && <p className="whitespace-pre-wrap">{build.change}</p>}
      {build.risks && (
        <p className="whitespace-pre-wrap">
          <strong className="block">Known risks</strong>
          {build.risks}
        </p>
      )}
      {build.questions && (
        <div className={formClass}>
          <strong className="block">Questions for a lead</strong>
          {build.available && !build.approved_at && (
            <p className="text-body-xs-regular text-secondary">
              {review.checked_at && `Preview server and installed packs checked ${displayDate(review.checked_at)}. `}A
              lead must answer before testers can claim new checks.
            </p>
          )}
          <p className="whitespace-pre-wrap">{build.questions}</p>
          {review.can_manage && build.available && !build.approved_at && (
            <form
              className="space-y-2"
              onSubmit={(event) => {
                event.preventDefault();
                void send("clarify", formFields(event.currentTarget));
              }}
            >
              <Field title="Answer for testers">
                <textarea name="answer" className={inputClass} required maxLength={2000} rows={2} />
              </Field>
              <ActionButton label="Record answer" submit disabled={busy} />
            </form>
          )}
        </div>
      )}
      {!build.questions && decision && (
        <div className={formClass}>
          <strong className="block">Answer for testers</strong>
          <p className="whitespace-pre-wrap">{decision.answer}</p>
          <p className="text-body-xs-regular text-secondary">
            {decision.actor || "Project lead"} · {displayDate(decision.at)}
          </p>
        </div>
      )}
      {build.approved_at && (
        <p className="text-body-sm-medium text-primary">
          QA approved by {build.approved_by} · {displayDate(build.approved_at)}
        </p>
      )}
      <Checklist panel={panel} />
      {build.staff && <CopyDraft text={build.staff} title="Staff testing request" />}
      <History entries={build.records} />
      <ReleasePreparation panel={panel} />
    </>
  );
}

export const ReviewQA = observer(function ReviewQA(props: ReviewProps) {
  const { workspaceSlug, issueId, projectId, issueServiceType, disabled } = props;
  const { data: user } = useUser();
  const { attachment, issue } = useIssueDetail(issueServiceType);
  const [open, setOpen] = useState(true);
  const [selected, setSelected] = useState("");
  const [busy, setBusy] = useState(false);
  const path = qaPath(workspaceSlug, issueId);
  const { data, error, mutate } = useSWR(
    user?.id ? [path, user.id, selected] : null,
    () => qaClient.review(path, selected),
    {
      refreshInterval: (state) => (state?.enabled && state.tracking && !state.paused ? 120000 : 0),
      shouldRetryOnError: false,
    }
  );
  useReviewRefresh(mutate);
  // A tester may have attached evidence since this lead opened the issue.
  // Refresh the same attachment store when the build or sign-off changes.
  const candidate = data?.enabled && data.can_test ? data.build : null;
  useSWR(
    user?.id && candidate ? [path, "evidence", user.id, candidate.id, candidate.approved_at] : null,
    () => attachment.fetchAttachments(workspaceSlug, projectId, issueId),
    { shouldRetryOnError: false }
  );

  if (error) {
    if (issue.getIssueById(issueId)?.name.trim().toLowerCase() !== "review") return null;
    return (
      <div className={lineClass}>
        <span className="text-secondary">QA is unavailable.</span>
        <ActionButton label="Reload" onClick={() => void mutate()} />
      </div>
    );
  }
  if (!data) return null;
  if (!data.enabled) return <LinkedEvidence {...data} slug={workspaceSlug} />;
  const review = disabled ? { ...data, can_test: false, can_manage: false, can_release: false } : data;
  const { build } = review;
  const files = (attachment.getAttachmentsByIssueId(issueId) ?? []).flatMap((id) => {
    const file = attachment.getAttachmentById(id);
    return file ? [{ id: file.id, name: file.attributes.name }] : [];
  });
  if (build?.screenshot && !files.some((file) => file.id === build.screenshot?.id)) {
    files.push({ id: build.screenshot.id, name: build.screenshot.name });
  }

  const send: Operation = async (action, fields = {}, upload) => {
    if (busy || !review.can_test) return false;
    setBusy(true);
    try {
      const payload: Record<string, unknown> = { ...fields, action, build_id: build?.id };
      for (const field of ["target_id", "evidence_id", "screenshot_id"]) {
        if (!payload[field]) delete payload[field];
      }
      if (upload) {
        const asset = await attachment.createAttachment(workspaceSlug, projectId, issueId, upload.file);
        payload[upload.field] = asset.id;
      }
      const saved = await qaClient.action(path, payload);
      if (selected) await mutate();
      else await mutate(saved, false);
      void revalidate([qaPath(workspaceSlug), user?.id]);
      return true;
    } catch (exception) {
      setToast({ type: "error", title: "Review update failed", message: errorMessage(exception) });
      void mutate();
      return false;
    } finally {
      setBusy(false);
    }
  };
  const current = !build?.superseded_at;
  const prs = current ? review.prs : (build?.prs ?? []);
  return (
    <EntityDetailWidgetSection
      title="Review and QA"
      count={build?.checks.length ?? 0}
      isOpen={open}
      onToggle={() => setOpen(!open)}
    >
      <div className="min-w-0 space-y-3 text-body-sm-regular break-words text-primary" aria-busy={busy}>
        <div className={lineClass}>
          {review.history.length > 1 && (
            <select
              aria-label="Review build history"
              value={selected}
              onChange={(event) => setSelected(event.target.value)}
              disabled={busy}
              className="max-w-full min-w-0 rounded-md border border-subtle bg-surface-1 p-1.5"
            >
              <option value="">Current build</option>
              {review.history.slice(1).map((item) => (
                <option key={item.id} value={item.id}>
                  {item.server} · {compact(item.beh)} / {compact(item.res)} · {displayDate(item.verified_at)}
                </option>
              ))}
            </select>
          )}
          {!review.tracking && review.can_manage && (
            <ActionButton label="Enable QA" primary disabled={busy} onClick={() => void send("track")} />
          )}
          {current && review.tracking && review.can_test && !review.paused && (
            <ActionButton label="Check preview" disabled={busy} onClick={() => void send("sync")} />
          )}
          {current && review.tracking && review.can_manage && (
            <ActionButton
              label={review.paused ? "Resume QA" : "Pause QA"}
              disabled={busy}
              onClick={() => void send(review.paused ? "resume" : "pause")}
            />
          )}
          {current && review.checked_at && (
            <span className="text-body-xs-regular text-secondary">Checked {displayDate(review.checked_at)}</span>
          )}
        </div>
        {!review.tracking && <p>A lead can enable QA for this existing Review.</p>}
        {review.tracking && (build?.reason || review.reason) && (
          <p role="status" className="rounded-md bg-surface-2 p-2">
            {build?.reason || review.reason}
          </p>
        )}
        <Pulls prs={prs} />
        {build && <BuildPanel key={build.id} panel={{ build, review, send, files, busy, workspaceSlug }} />}
      </div>
    </EntityDetailWidgetSection>
  );
});
