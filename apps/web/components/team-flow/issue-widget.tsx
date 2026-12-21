/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useEffect, useState } from "react";
import { observer } from "mobx-react";
import useSWR from "swr";
import { Button } from "@makeplane/propel/components/button";
import { EntityDetailWidgetSection } from "@plane/blocks/entity-detail";
import Link from "next/link";
import { generateWorkItemLink } from "@plane/utils";
import { TEAM_REFRESH_EVENT } from "@/components/team/helpers";
import { useProject } from "@/hooks/store/use-project";
import { BriefEditor, BriefHistory, BriefText } from "./brief";
import { flowPath, flowService } from "./client";
import type { Brief, FlowDetail, WorkflowAction } from "./types";

type Props = {
  workspaceSlug: string;
  issueId: string;
  projectId: string;
  disabled: boolean;
};

type Step = NonNullable<FlowDetail["step"]>;

const actionLabel: Record<WorkflowAction, string> = {
  pause: "Pause",
  resume: "Resume",
  takeover: "Take over",
  cancel: "Cancel automatic work",
  independent: "Allow independent work",
};

const confirmText: Partial<Record<WorkflowAction, string>> = {
  takeover: "Stop the run and assign the work item to yourself? The branch and history will stay attached.",
  cancel: "Stop this assignment permanently? The card, work and history will stay available.",
  independent: "Allow this step to stand alone? Existing blockers still apply until removed or completed.",
};

function Controls({ step, busy, onAction }: { step: Step; busy: boolean; onAction: (action: WorkflowAction) => void }) {
  const [confirm, setConfirm] = useState<WorkflowAction | null>(null);
  const actions: WorkflowAction[] = [];
  if (step.assigned && !["manual", "delivered"].includes(step.status)) {
    if (step.status !== "cancelled") {
      actions.push(["paused", "failed"].includes(step.status) ? "resume" : "pause", "cancel");
    }
    actions.push("takeover");
  }
  if (!step.independent) actions.push("independent");
  if (!actions.length) return null;
  if (confirm && actions.includes(confirm)) {
    return (
      <div className="space-y-2">
        <p>{confirmText[confirm]}</p>
        <div className="flex flex-wrap gap-2">
          <Button
            stretch="auto"
            size="sm"
            variant="secondary"
            label="Go back"
            disabled={busy}
            onClick={() => setConfirm(null)}
          />
          <Button
            stretch="auto"
            size="sm"
            variant="primary"
            label={actionLabel[confirm]}
            loading={busy}
            onClick={() => {
              setConfirm(null);
              onAction(confirm);
            }}
          />
        </div>
      </div>
    );
  }
  return (
    <div className="flex flex-wrap gap-2">
      {actions.map((action) => (
        <Button
          stretch="auto"
          key={action}
          size="sm"
          variant="secondary"
          disabled={busy}
          label={actionLabel[action]}
          onClick={() => (confirmText[action] ? setConfirm(action) : onAction(action))}
        />
      ))}
    </div>
  );
}

function StageDetails({ step }: { step: Step }) {
  return (
    <div className="space-y-2">
      {step.blockers.length > 0 && (
        <div className="rounded-md border border-subtle px-3 py-2">
          <p className="text-body-xs-medium text-primary">Blocked by</p>
          <ul className="list-disc space-y-1 pl-4">
            {step.blockers.map((blocker, index) => (
              <li key={index}>{blocker}</li>
            ))}
          </ul>
        </div>
      )}
      {step.summary && <p className="break-words whitespace-pre-wrap">{step.summary}</p>}
      {step.qa && (
        <p>
          <span className="text-body-xs-medium text-secondary">QA · </span>
          {step.qa}
        </p>
      )}
      {step.repositories.length > 0 && <p className="text-secondary">{step.repositories.join(" · ")}</p>}
      {step.history.length > 0 && (
        <details>
          <summary className="cursor-pointer text-body-xs-medium text-secondary">Work history</summary>
          <ol className="mt-2 space-y-2">
            {step.history.map((event, index) => (
              <li key={index}>
                <time className="text-tertiary" dateTime={event.created_at}>
                  {new Date(event.created_at).toLocaleString()}
                </time>{" "}
                · {event.action}
                <p className="break-words whitespace-pre-wrap">{event.summary}</p>
              </li>
            ))}
          </ol>
        </details>
      )}
    </div>
  );
}

const FlowPanel = observer(function FlowPanel({ workspaceSlug, projectId, disabled, path }: Props & { path: string }) {
  const { getProjectIdentifierById } = useProject();
  const [open, setOpen] = useState<boolean | null>(null);
  const [edit, setEdit] = useState<{ base: Brief; draft: Brief } | null>(null);
  const draft = edit?.draft;
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const { data, error, mutate } = useSWR(path, (url) => flowService.detail(url), { shouldRetryOnError: false });

  useEffect(() => {
    const refresh = () => void mutate();
    window.addEventListener(TEAM_REFRESH_EVENT, refresh);
    return () => window.removeEventListener(TEAM_REFRESH_EVENT, refresh);
  }, [mutate]);

  if (error || !data) return null;
  const { brief, plan, step, versions } = data;
  const projectIdentifier = getProjectIdentifierById(projectId);
  const canEdit = data.can_edit && !disabled;
  const status = step?.agent && step.assigned ? `${step.agent} · ${step.status}` : step?.module_name;
  const submit = async (action?: WorkflowAction) => {
    if (busy || (!action && !draft)) return;
    setBusy(true);
    setNotice("");
    try {
      if (action) {
        await mutate(await flowService.control(path, action), { revalidate: false });
      } else if (draft) {
        await mutate(await flowService.saveBrief(path, draft), { revalidate: false });
        setEdit(null);
      }
    } catch {
      setNotice("Couldn’t save. Check the latest work item and try again.");
      await mutate();
    } finally {
      setBusy(false);
    }
  };

  return (
    <EntityDetailWidgetSection
      title="Brief"
      titleAccessory={status && <span className="truncate text-body-xs-regular text-secondary">{status}</span>}
      isOpen={open ?? !!step?.blockers.length}
      onToggle={() => setOpen(!(open ?? !!step?.blockers.length))}
      actions={
        canEdit && !draft ? (
          <Button
            stretch="auto"
            size="sm"
            variant="secondary"
            label={brief.version ? "Edit brief" : "Add brief"}
            onClick={() => {
              setEdit({ base: brief, draft: brief });
              setOpen(true);
            }}
          />
        ) : undefined
      }
    >
      <div className="space-y-3 text-body-xs-regular text-primary">
        {notice && (
          <p role="alert" className="text-danger-primary">
            {notice}
          </p>
        )}
        {step && <StageDetails step={step} />}
        {step && !disabled && data.can_control && (
          <Controls step={step} busy={busy} onAction={(action) => void submit(action)} />
        )}
        {plan && (
          <div className="space-y-2 rounded-md border border-subtle p-3">
            {projectIdentifier && (
              <Link
                className="text-body-xs-medium text-accent-primary"
                href={generateWorkItemLink({
                  workspaceSlug,
                  projectId,
                  issueId: plan.id,
                  projectIdentifier,
                  sequenceId: plan.sequence_id,
                })}
              >
                {projectIdentifier}-{plan.sequence_id} · {plan.name}
              </Link>
            )}
            <BriefText brief={plan.brief} />
          </div>
        )}
        {edit && canEdit ? (
          <BriefEditor
            base={edit.base}
            draft={edit.draft}
            current={brief}
            onChange={(value) => setEdit(value ? { ...edit, draft: value } : null)}
            onMerge={(next) => setEdit({ base: brief, draft: next })}
            busy={busy}
            onSave={() => void submit()}
          />
        ) : (
          (!plan || brief.version > 0) && <BriefText brief={brief} />
        )}
        <BriefHistory path={path} versions={versions} />
      </div>
    </EntityDetailWidgetSection>
  );
});

export function TeamFlowWidget(props: Props) {
  const path = flowPath(props.workspaceSlug, props.projectId, props.issueId);
  return <FlowPanel key={path} {...props} path={path} />;
}
