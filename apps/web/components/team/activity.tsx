/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useEffect, useState } from "react";
import { observer } from "mobx-react";
import Link from "next/link";
import useSWR from "swr";
import { Badge } from "@makeplane/propel/components/badge";
import { Button } from "@makeplane/propel/components/button";
import { Input } from "@makeplane/propel/components/input";
import { setToast } from "@plane/blocks/toast";
import { calculateTimeAgo } from "@plane/utils";
import { useUser } from "@/hooks/store/user/user-user";
import { teamClient } from "./client";
import {
  errorDetail,
  errorStatus,
  isForbiddenError,
  itemPath,
  peoplePath,
  shouldRetryTeamError,
  TEAM_REFRESH_EVENT,
} from "./helpers";

const statusLabels = {
  pending: "Queued",
  running: "Working",
  waiting: "Waiting for input",
  completed: "Finished",
  failed: "Failed",
  cancelled: "Cancelled",
};
const kindLabels = {
  work: "Work item",
  qa: "QA checklist",
  reply: "Conversation",
  preparation: "Engineering plan",
  linked_review: "Pull request review",
};
const failureLabels = {
  execution_limit: "The run reached its execution limit.",
  invalid_response: "The response could not be applied.",
  unavailable: "The service was unavailable after retries.",
};
const limitLabels = { daily_limit: "Jobs per 24 hours", concurrency: "Concurrent jobs" };
const limitKeys = ["daily_limit", "concurrency"] as const;
type Limits = Record<keyof typeof limitLabels, number>;
type Activity = {
  entries: {
    id: string;
    kind: keyof typeof kindLabels;
    status: keyof typeof statusLabels;
    identifier?: string;
    room_id?: string;
    updated_at: string;
    working_since?: string;
    lease_until?: string;
    retry_at?: string;
    failure?: keyof typeof failureLabels;
  }[];
  counts: { total: number; failed: number };
  limits?: Limits;
  maximum?: Limits;
  audit?: (Partial<Limits> & {
    id: string;
    action: "agent_settings" | "agent_limits";
    created_at: string;
    actor_name: string | null;
    paused?: boolean;
    permissions?: string[];
  })[];
};

type Props = { workspaceSlug: string; userId: string; admin: boolean };

function Entry({ row, workspaceSlug }: { row: Activity["entries"][number]; workspaceSlug: string }) {
  const time = row.retry_at ?? row.working_since ?? row.updated_at;
  const expired = row.lease_until && Date.parse(row.lease_until) <= Date.now();
  const state = expired ? "Recovering" : row.retry_at ? "Retry scheduled" : statusLabels[row.status];
  const href = row.identifier ? itemPath(workspaceSlug, row.identifier) : peoplePath(workspaceSlug, row.room_id);
  return (
    <li className="space-y-1 border-b border-subtle py-2 last:border-0">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Link href={href} className="min-w-0 truncate text-body-xs-medium text-accent-primary">
          {row.identifier && `${row.identifier} · `}
          {kindLabels[row.kind]}
        </Link>
        <Badge variant="neutral" size="sm" label={state} />
      </div>
      <time className="text-caption-md-regular text-tertiary" dateTime={time} title={new Date(time).toLocaleString()}>
        {row.retry_at
          ? `Retry at ${new Date(time).toLocaleString()}`
          : row.working_since
            ? `Started ${calculateTimeAgo(time)}`
            : calculateTimeAgo(time)}
      </time>
      {row.failure && <p className="text-body-xs-regular text-secondary">{failureLabels[row.failure]}</p>}
    </li>
  );
}

type LimitProps = {
  values: Limits;
  maximum: Limits;
  save: (updates: Partial<Limits>, expected: Limits) => Promise<boolean>;
};

function LimitEditor({ values, maximum, save }: LimitProps) {
  const [draft, setDraft] = useState<{ base: Limits; daily_limit: string; concurrency: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const edit = draft ?? {
    base: values,
    daily_limit: String(values.daily_limit),
    concurrency: String(values.concurrency),
  };
  const changes: Partial<Limits> = {};
  for (const key of limitKeys) {
    if (Number(edit[key]) !== edit.base[key]) changes[key] = Number(edit[key]);
  }
  const valid = limitKeys.every(
    (key) =>
      changes[key] === undefined ||
      (Number.isInteger(Number(edit[key])) && Number(edit[key]) >= 1 && Number(edit[key]) <= maximum[key])
  );
  const stale = limitKeys.some((key) => edit.base[key] !== values[key]);
  const disabled = busy || !valid || stale || !Object.keys(changes).length;
  const submit = async () => {
    if (disabled) return;
    setBusy(true);
    try {
      if (await save(changes, edit.base)) setDraft(null);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="space-y-2"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <div className="grid grid-cols-2 gap-2">
        {limitKeys.map((key) => (
          <label key={key} className="flex min-w-0 flex-col gap-1 text-body-xs-medium text-secondary">
            {limitLabels[key]}
            <Input
              size="lg"
              aria-label={limitLabels[key]}
              type="number"
              min={1}
              max={Math.max(maximum[key], edit.base[key])}
              step={1}
              value={edit[key]}
              disabled={busy}
              onChange={(event) => setDraft({ ...edit, [key]: event.target.value })}
            />
            <span className="text-caption-md-regular text-tertiary">1–{maximum[key]}</span>
          </label>
        ))}
      </div>
      {stale && <p role="alert">Another administrator changed the limits. Reset to see the current values.</p>}
      <div className="flex flex-wrap gap-2">
        <Button
          variant="primary"
          size="sm"
          stretch="auto"
          type="submit"
          disabled={disabled}
          loading={busy}
          label="Save limits"
        />
        {draft && (
          <Button
            variant="secondary"
            size="sm"
            stretch="auto"
            type="button"
            disabled={busy}
            label="Reset"
            onClick={() => setDraft(null)}
          />
        )}
      </div>
    </form>
  );
}

function History({ audit }: { audit: NonNullable<Activity["audit"]> }) {
  if (!audit.length) return null;
  return (
    <details className="mt-3">
      <summary className="cursor-pointer text-body-xs-medium text-secondary">Setting changes</summary>
      <ul className="mt-2 space-y-2">
        {audit.map((change) => (
          <li key={change.id}>
            <p className="text-caption-md-regular text-tertiary">
              {change.actor_name || "Administrator"} · {new Date(change.created_at).toLocaleString()}
            </p>
            <p className="text-body-xs-regular text-primary">
              {change.action === "agent_limits"
                ? limitKeys
                    .filter((key) => change[key] != null)
                    .map((key) => `${limitLabels[key]} · ${change[key]}`)
                    .join(", ")
                : [change.paused ? "Paused" : "Active", change.permissions?.join(", ") || "No permissions"].join(" · ")}
            </p>
          </li>
        ))}
      </ul>
    </details>
  );
}

export const AgentActivity = observer(function AgentActivity({ workspaceSlug, userId, admin }: Props) {
  const viewer = useUser().data?.id;
  const path = `/api/workspaces/${workspaceSlug}/team/agents/${userId}/activity/`;
  const { data, mutate, error } = useSWR<Activity>(
    viewer ? [path, viewer, admin] : null,
    async () => (await teamClient.get(path)).data,
    {
      shouldRetryOnError: shouldRetryTeamError,
      keepPreviousData: false,
      refreshInterval: (current) =>
        current?.entries.some((row) => ["running", "pending"].includes(row.status)) ? 30000 : 0,
    }
  );
  useEffect(() => {
    const refresh = () => void mutate();
    window.addEventListener(TEAM_REFRESH_EVENT, refresh);
    return () => window.removeEventListener(TEAM_REFRESH_EVENT, refresh);
  }, [mutate]);
  if (isForbiddenError(error) || errorStatus(error) === 404) return null;
  if (error)
    return (
      <p role="alert" className="mb-4 text-body-xs-regular text-secondary">
        Run history unavailable.
      </p>
    );
  if (!data) return null;
  const save = async (updates: Partial<Limits>, expected: Limits) => {
    try {
      const result = await teamClient.post(path, { ...updates, expected });
      await mutate(result.data, { revalidate: false });
      setToast({ type: "success", title: "Limits saved", message: "New jobs use the updated limits." });
      return true;
    } catch (reason) {
      setToast({ type: "error", title: "Could not update limits", message: errorDetail(reason) });
      void mutate();
      return false;
    }
  };
  return (
    <section className="mb-6 space-y-2 text-body-xs-regular text-secondary">
      <h3 className="text-body-sm-medium text-primary">Agent runs</h3>
      <p>
        Last 24 hours · {data.counts.total} visible runs · {data.counts.failed} failed
      </p>
      <p className="text-caption-md-regular text-tertiary">Only work and conversations you can access are included.</p>
      {data.entries.length ? (
        <>
          <ul>
            {data.entries.slice(0, 3).map((row) => (
              <Entry key={row.id} row={row} workspaceSlug={workspaceSlug} />
            ))}
          </ul>
          {data.entries.length > 3 && (
            <details>
              <summary className="cursor-pointer text-body-xs-medium text-accent-primary">More runs</summary>
              <ul>
                {data.entries.slice(3).map((row) => (
                  <Entry key={row.id} row={row} workspaceSlug={workspaceSlug} />
                ))}
              </ul>
            </details>
          )}
        </>
      ) : (
        <p>No recent runs to show.</p>
      )}
      {admin && data.limits && data.maximum && (
        <details className="rounded-md border border-subtle p-3">
          <summary className="cursor-pointer text-body-xs-medium text-primary">Execution limits</summary>
          <div className="mt-3">
            <LimitEditor key={path} values={data.limits} maximum={data.maximum} save={save} />
            <History audit={data.audit ?? []} />
          </div>
        </details>
      )}
    </section>
  );
});
