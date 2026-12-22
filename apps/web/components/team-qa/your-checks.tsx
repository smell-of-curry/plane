/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { observer } from "mobx-react";
import { Link } from "@/app/compat/workspace-router";
import useSWR from "swr";
import { itemPath } from "@/components/team/helpers";
import { useUser } from "@/hooks/store/user";
import { qaClient, qaPath, useReviewRefresh } from "./client";
import { queue } from "./helpers";

export const YourQAChecks = observer(function YourQAChecks({ workspaceSlug }: { workspaceSlug: string }) {
  const { data: user } = useUser();
  const url = qaPath(workspaceSlug);
  const { data, error, mutate } = useSWR(user?.id && workspaceSlug ? [url, user.id] : null, () => qaClient.list(url), {
    refreshInterval: 120000,
    shouldRetryOnError: false,
  });
  useReviewRefresh(mutate);
  if (error || !data) return null;
  const reviews = queue(data);
  if (!reviews.length) return null;
  return (
    <section aria-label="Game testing" className="space-y-2">
      <h3 className="text-body-md-medium text-primary">Game testing</h3>
      <ul className="divide-y divide-subtle overflow-hidden rounded-lg border border-subtle bg-surface-1">
        {reviews.map((review) => (
          <li key={review.id}>
            <Link
              className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 hover:bg-surface-2"
              to={itemPath(workspaceSlug, review.identifier) + "#qa"}
            >
              <span className="min-w-0 text-body-sm-medium break-words text-primary">{review.name}</span>
              <span className="text-body-xs-regular text-secondary">
                {review.mine ? `${review.mine} in progress` : `${review.open_checks} available`}
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
});
