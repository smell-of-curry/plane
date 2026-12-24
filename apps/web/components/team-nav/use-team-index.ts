/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { createContext, useContext, useMemo } from "react";
import useSWR from "swr";
import { teamNavService } from "./api";
import { withWork, workKey, type DirectoryWork } from "./directory";
import { teamIndexKey } from "./helpers";
import { useUser } from "@/hooks/store/user";
import { teamClient } from "../team/client";
import { shouldRetryTeamError } from "../team/helpers";

// Settings and account pages can use the same key without mounting TeamLive.
export const LiveWorkspace = createContext<string | undefined>(undefined);

export function useTeamIndex(workspaceSlug: string | undefined) {
  const live = useContext(LiveWorkspace);
  const { data: viewer } = useUser();
  const slug = workspaceSlug || "";
  const split = !!slug && live === slug;
  const work = useSWR<DirectoryWork>(
    split && viewer?.id ? [workKey(slug), viewer.id] : null,
    () => teamNavService.getWork(slug),
    {
      revalidateOnFocus: false,
      revalidateOnReconnect: true,
      shouldRetryOnError: (error) => ![401, 403, 404].includes(error?.response?.status),
    }
  );
  const swr = useSWR(slug ? teamIndexKey(slug) : null, () => teamClient.index(slug, split), {
    revalidateOnFocus: !split,
    revalidateOnReconnect: true,
    shouldRetryOnError: shouldRetryTeamError,
  });
  const base = !swr.error && viewer?.id === swr.data?.me ? swr.data : undefined;
  const extra = work.error ? undefined : work.data;
  const data = useMemo(() => withWork(base, extra), [base, extra]);
  return {
    data,
    isLoading: swr.isLoading,
    error: swr.error,
    mutate: swr.mutate,
    workError: work.error,
    refreshWork: work.mutate,
  };
}
