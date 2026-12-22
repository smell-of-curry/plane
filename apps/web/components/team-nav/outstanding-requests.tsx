/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import Link from "next/link";
import { YourQAChecks } from "@/components/team-qa/your-checks";
import { useUser } from "@/hooks/store/user";
import { teamNavService } from "./api";
import { alertHref, outstandingRequests, personName, requestAnswerHref } from "./helpers";
import { useTeamIndex } from "./use-team-index";

type Props = {
  workspaceSlug: string;
  userId: string;
};

export function TeamOutstandingRequests({ workspaceSlug, userId }: Props) {
  const { data: currentUser } = useUser();
  const { data, mutate } = useTeamIndex(workspaceSlug);

  if (!currentUser?.id || currentUser.id !== userId || !data) return null;

  const requests = outstandingRequests(data.requests, data.me);
  const alerts = data.alerts ?? [];

  const acknowledge = async (alertId: string) => {
    try {
      await teamNavService.acknowledgeAlert(workspaceSlug, alertId);
      await mutate();
    } catch {
      return;
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <YourQAChecks workspaceSlug={workspaceSlug} />

      {alerts.length > 0 && (
        <section className="rounded-lg border border-subtle bg-layer-1 p-4" aria-label="Your work">
          <h2 className="mb-3 text-body-sm-semibold text-primary">Your work</h2>
          <ul className="flex flex-col gap-2">
            {alerts.map((alert) => (
              <li
                key={alert.id}
                className="flex flex-col gap-1 rounded-md border border-subtle bg-surface-1 p-3 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0">
                  <p className="text-body-xs-medium text-tertiary">{alert.kind}</p>
                  <p className="truncate text-body-sm-regular text-primary">{alert.text}</p>
                </div>
                <div className="flex shrink-0 items-center gap-3">
                  {alert.project_id && alert.issue_id && (
                    <Link
                      href={
                        alert.kind === "qa"
                          ? alertHref(workspaceSlug, alert)
                          : `/${workspaceSlug}/projects/${alert.project_id}/issues/${alert.issue_id}/`
                      }
                      className="text-body-sm-medium text-accent-primary"
                    >
                      Open
                    </Link>
                  )}
                  <button
                    type="button"
                    className="text-body-sm-medium text-accent-primary"
                    onClick={() => void acknowledge(alert.id)}
                  >
                    Acknowledge
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      {requests.length > 0 && (
        <section className="rounded-lg border border-subtle bg-layer-1 p-4" aria-label="Outstanding requests">
          <h2 className="mb-3 text-body-sm-semibold text-primary">Outstanding requests</h2>
          <ul className="flex flex-col gap-2">
            {requests.map((request) => (
              <li
                key={request.id}
                className="flex flex-col gap-1 rounded-md border border-subtle bg-surface-1 p-3 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0">
                  <p className="text-body-xs-medium text-tertiary">
                    {personName(data.people, request.author_id)} · {request.kind}
                  </p>
                  <p className="truncate text-body-sm-regular text-primary">{request.text}</p>
                </div>
                <Link
                  href={requestAnswerHref(workspaceSlug, request)}
                  className="shrink-0 text-body-sm-medium text-accent-primary"
                >
                  Answer
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
