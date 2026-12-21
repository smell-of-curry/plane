/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useState } from "react";
import { observer } from "mobx-react";
import Link from "next/link";
import useSWR from "swr";
import { Button } from "@makeplane/propel/components/button";
import { CheckboxField } from "@makeplane/propel/components/checkbox-field";
import { generateWorkItemLink } from "@plane/utils";
import { useProject } from "@/hooks/store/use-project";
import { BriefText } from "./brief";
import { flowService } from "./client";
import type { AdoptionPreview } from "./types";

type Props = {
  workspaceSlug: string;
  projectId: string;
  moduleId: string;
};

type FormProps = Props & {
  preview: Extract<AdoptionPreview, { available: true }>;
  onApply: (requestId: string, agents: string[], repositories: string[]) => Promise<void>;
};

function toggled(current: string[], item: string) {
  return current.includes(item) ? current.filter((id) => id !== item) : [...current, item];
}

const ReviewForm = observer(function ReviewForm(props: FormProps) {
  const { workspaceSlug, projectId, preview, onApply } = props;
  const { getProjectIdentifierById } = useProject();
  const projectIdentifier = getProjectIdentifierById(projectId);
  const [requestId] = useState(() => crypto.randomUUID());
  const [agents, setAgents] = useState<string[]>([]);
  const [repositories, setRepositories] = useState<string[]>([]);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const hasChanges = agents.length > 0 || preview.links.length > 0;
  const needsRepository = agents.length > 0 && repositories.length === 0;

  const apply = async () => {
    if (!confirmed || !hasChanges || needsRepository || busy) return;
    setBusy(true);
    try {
      await onApply(requestId, agents, repositories);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-3 space-y-3">
      <p className="text-secondary">
        {preview.template} · {preview.status}
      </p>
      <div className="space-y-2">
        {preview.issues.map((issue) => (
          <div key={issue.id}>
            <Link
              className="text-body-xs-medium text-accent-primary"
              href={generateWorkItemLink({
                workspaceSlug,
                projectId,
                issueId: issue.id,
                projectIdentifier,
                sequenceId: issue.sequence_id,
              })}
            >
              {projectIdentifier}-{issue.sequence_id} · {issue.name}
            </Link>
            <p className="text-secondary">
              {issue.state} · {issue.owners.join(", ") || "Unassigned"}
            </p>
            {(issue.files > 0 || issue.links > 0) && (
              <p className="text-tertiary">
                {issue.files} attachments · {issue.links} links
              </p>
            )}
          </div>
        ))}
      </div>
      <BriefText brief={preview.brief} />
      {preview.reasons.length > 0 ? (
        <ul className="list-disc space-y-1 pl-4 text-secondary">
          {preview.reasons.map((reason) => (
            <li key={reason}>{reason}</li>
          ))}
        </ul>
      ) : (
        <>
          {preview.links.length > 0 && (
            <div>
              <p className="text-body-xs-medium">Suggested links</p>
              {preview.links.map((link) => (
                <p key={link.from + link.to} className="text-secondary">
                  {link.from} {link.kind === "blocked_by" ? "is blocked by" : "relates to"} {link.to}
                </p>
              ))}
            </div>
          )}
          {!preview.ready ? (
            <p className="text-secondary">
              Add the outcome and acceptance criteria to the plan before assigning agents.
            </p>
          ) : (
            <>
              <p className="text-secondary">
                Agents can start only on active modules after prerequisites are complete.
              </p>
              {preview.issues.map(
                (item) =>
                  item.candidate && (
                    <CheckboxField
                      key={item.key}
                      size="md"
                      label={`Assign ${item.name} to ${item.candidate}`}
                      checked={agents.includes(item.key)}
                      disabled={busy}
                      onCheckedChange={() => {
                        setAgents(toggled(agents, item.key));
                        setConfirmed(false);
                      }}
                    />
                  )
              )}
              {agents.length > 0 && (
                <div className="space-y-1">
                  <p className="text-body-xs-medium">Allowed repositories</p>
                  {preview.repositories.map((repo) => (
                    <CheckboxField
                      key={repo}
                      size="md"
                      label={repo}
                      checked={repositories.includes(repo)}
                      disabled={busy}
                      onCheckedChange={() => {
                        setRepositories(toggled(repositories, repo));
                        setConfirmed(false);
                      }}
                    />
                  ))}
                  {needsRepository && <p className="text-secondary">Select a configured repository first.</p>}
                </div>
              )}
            </>
          )}
          {hasChanges && (
            <>
              <CheckboxField
                size="md"
                label={agents.length ? "I reviewed the plan, links and selected assignments" : "I reviewed these links"}
                checked={confirmed}
                disabled={busy}
                onCheckedChange={() => setConfirmed(!confirmed)}
              />
              <Button
                size="sm"
                stretch="auto"
                variant="primary"
                disabled={!confirmed || needsRepository || busy}
                loading={busy}
                label={agents.length ? "Apply and enable selected agents" : "Add links only"}
                onClick={() => void apply()}
              />
            </>
          )}
        </>
      )}
    </div>
  );
});

export function AdoptionReview(props: Props) {
  const { workspaceSlug, projectId, moduleId } = props;
  const path = `/api/workspaces/${workspaceSlug}/team/flow/projects/${projectId}/modules/${moduleId}/adoption/`;
  const [notice, setNotice] = useState("");
  const { data, error, mutate } = useSWR(path, (url) => flowService.adoption(url), {
    shouldRetryOnError: false,
    revalidateOnFocus: false,
  });
  if (error || !data) return null;
  if (!data.available)
    return notice ? (
      <p role="status" className="text-body-xs-regular text-secondary">
        {notice}
      </p>
    ) : null;

  const apply = async (requestId: string, agents: string[], repositories: string[]) => {
    if (!data.review) return;
    try {
      await flowService.adopt(path, data.review, requestId, agents, repositories);
      setNotice(agents.length ? "Selected assignments enabled." : "Links added. Assignments unchanged.");
    } catch {
      setNotice("Check the latest module and review the changes again.");
    }
    await mutate();
  };

  return (
    <details className="border-t border-subtle pt-3 text-body-xs-regular text-primary">
      <summary className="cursor-pointer text-body-xs-medium">Review existing workflow</summary>
      {notice && (
        <p role="status" className="mt-2 text-secondary">
          {notice}
        </p>
      )}
      <ReviewForm key={data.review} {...props} preview={data} onApply={apply} />
    </details>
  );
}
