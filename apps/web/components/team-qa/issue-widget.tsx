/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useEffect, useRef, useState } from "react";
import { observer } from "mobx-react";
import { Link, useLocation } from "@/app/compat/workspace-router";
import useSWR, { mutate as revalidate } from "swr";
import { useTranslation } from "@plane/i18n";
import { EntityDetailWidgetSection } from "@plane/blocks/entity-detail";
import { setToast } from "@plane/blocks/toast";
import { itemPath } from "@/components/team/helpers";
import { useIssueDetail } from "@/hooks/store/use-issue-detail";
import { useUser } from "@/hooks/store/user";
import { Checklist } from "./checklist";
import { qaClient, qaPath, useReviewRefresh } from "./client";
import { EvidenceEntry, History, Preview, Pulls } from "./evidence";
import { ActionButton, lineClass, linkClass } from "./fields";
import { displayDate, errorMessage, latestClientRun, progress } from "./helpers";
import { TestingGuide } from "./testing-guide";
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
          <Link className={linkClass} to={itemPath(slug, item.identifier) + "#qa"}>
            Open Review and QA
          </Link>
        </details>
      ))}
    </div>
  );
}

function BuildPanel({ panel }: { panel: Panel }) {
  const { build, review, busy, send } = panel;
  const current = !build.superseded_at;
  const clientRun = latestClientRun(build);
  return (
    <>
      <TestingGuide panel={panel} />
      {clientRun && (
        <div className="rounded-md border border-subtle bg-surface-2 px-3 py-2 text-body-xs-regular" role="status">
          <EvidenceEntry row={clientRun} />
        </div>
      )}
      <Checklist panel={panel} />
      <details className="group/details border-t border-subtle pt-3 text-secondary">
        <summary className="cursor-pointer text-body-sm-medium text-secondary hover:text-primary">
          {review.can_manage ? "Preview controls and technical details" : "Technical details"}
        </summary>
        <div className="mt-3 min-w-0 space-y-3">
          {current && review.tracking && (
            <div className={lineClass}>
              {review.can_test && !review.paused && build.available && (
                <ActionButton label="Check preview" disabled={busy} onClick={() => void send("sync")} />
              )}
              {review.can_manage && (
                <ActionButton
                  label={review.paused ? "Resume QA" : "Pause QA"}
                  disabled={busy}
                  onClick={() => void send(review.paused ? "resume" : "pause")}
                />
              )}
              {review.checked_at && (
                <span className="text-body-xs-regular">Checked {displayDate(review.checked_at)}</span>
              )}
            </div>
          )}
          {build.change && (
            <p className="whitespace-pre-wrap">
              <strong className="block text-primary">What changed</strong>
              {build.change}
            </p>
          )}
          {build.risks && (
            <p className="whitespace-pre-wrap">
              <strong className="block text-primary">Known risks</strong>
              {build.risks}
            </p>
          )}
          <Pulls prs={current ? review.prs : build.prs} />
          <Preview build={build} slug={panel.workspaceSlug} issueId={review.issue_id} />
        </div>
      </details>
      <History entries={build.records} />
      <ReleasePreparation panel={panel} />
    </>
  );
}

function WaitingForBuild({ review, send, busy }: Pick<Panel, "review" | "send" | "busy">) {
  return (
    <>
      <div className={lineClass}>
        <span role="status" className="text-secondary">
          {review.tracking
            ? review.reason || "Waiting for a preview."
            : "A project lead can enable testing for this review."}
        </span>
        {!review.tracking && review.can_manage && (
          <ActionButton label="Enable QA" primary disabled={busy} onClick={() => void send("track")} />
        )}
        {review.tracking && review.can_test && !review.paused && (
          <ActionButton label="Check preview" disabled={busy} onClick={() => void send("sync")} />
        )}
        {review.tracking && review.can_manage && (
          <ActionButton
            label={review.paused ? "Resume QA" : "Pause QA"}
            disabled={busy}
            onClick={() => void send(review.paused ? "resume" : "pause")}
          />
        )}
      </div>
      {!!review.prs.length && (
        <details className="space-y-2">
          <summary className="cursor-pointer text-secondary">Technical details</summary>
          <Pulls prs={review.prs} />
        </details>
      )}
    </>
  );
}

export const ReviewQA = observer(function ReviewQA(props: ReviewProps) {
  const { workspaceSlug, issueId, projectId, issueServiceType, disabled } = props;
  const { t } = useTranslation();
  const { data: user } = useUser();
  const { attachment, issue } = useIssueDetail(issueServiceType);
  const section = useRef<HTMLDivElement>(null);
  const { hash } = useLocation();
  const [open, setOpen] = useState(true);
  const [selected, setSelected] = useState("");
  const [busy, setBusy] = useState(false);
  const path = qaPath(workspaceSlug, issueId);
  const { data, error, mutate } = useSWR(
    user?.id ? [path, user.id, selected] : null,
    () => qaClient.review(path, selected),
    {
      refreshInterval: (state) =>
        state?.enabled && state.tracking && !state.paused && open && !selected && !state.build?.approved_at ? 5000 : 0,
      shouldRetryOnError: false,
      dedupingInterval: 500,
    }
  );
  useReviewRefresh(mutate);
  const loaded = !!data?.enabled && !error;
  useEffect(() => {
    if (loaded && hash === "#qa") section.current?.scrollIntoView({ block: "start" });
  }, [loaded, hash, issueId]);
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
      else await mutate(saved, true);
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
  const stats = build && progress(build.checks);
  const partial = review.summary.partial ?? 0;
  return (
    <div id="qa" ref={section} className="min-w-0 scroll-mt-4 wrap-anywhere">
      <EntityDetailWidgetSection
        title="Review and QA"
        titleAccessory={
          build && stats && build.checks.length > 0 ? (
            <span className="text-body-xs-regular text-secondary" aria-live="polite">
              {stats.passed} of {build.checks.length} passed{partial > 0 && ` · ${partial} ${t("team_qa.partial")}`}
              {stats.excepted > 0 && ` · ${stats.excepted} excepted`}
            </span>
          ) : undefined
        }
        isOpen={open}
        onToggle={() => setOpen(!open)}
      >
        <div
          className="min-w-0 space-y-3 text-body-sm-regular text-primary [&_button:focus-visible]:outline-2 [&_button:focus-visible]:outline-accent-strong motion-safe:[&_button]:transition-colors motion-safe:[&_button]:duration-150"
          aria-busy={busy}
        >
          {review.history.length > 1 && (
            <select
              aria-label="Review build history"
              value={selected}
              onChange={(event) => setSelected(event.target.value)}
              disabled={busy}
              className="max-w-full min-w-0 rounded-md border border-subtle bg-surface-1 p-1.5"
            >
              <option value="">Current preview</option>
              {review.history.slice(1).map((item) => (
                <option key={item.id} value={item.id}>
                  {item.server} · {displayDate(item.verified_at)}
                </option>
              ))}
            </select>
          )}

          {build ? (
            <BuildPanel key={build.id} panel={{ build, review, send, files, busy, workspaceSlug }} />
          ) : (
            <WaitingForBuild review={review} send={send} busy={busy} />
          )}
        </div>
      </EntityDetailWidgetSection>
    </div>
  );
});
