/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useEffect } from "react";
import useSWR from "swr";
import { teamNavService } from "./api";
import { TEAM_REFRESH_EVENT, teamIndexKey } from "./helpers";
import type { TTeamIndex } from "./types";

export function useTeamIndex(workspaceSlug: string | undefined) {
  const key = workspaceSlug ? teamIndexKey(workspaceSlug) : null;
  const swr = useSWR<TTeamIndex>(key, () => teamNavService.getIndex(workspaceSlug as string), {
    revalidateOnFocus: true,
    revalidateOnReconnect: true,
  });

  const refreshIndex = swr.mutate;
  useEffect(() => {
    if (!workspaceSlug) return;
    const refresh = () => {
      void refreshIndex();
    };
    window.addEventListener(TEAM_REFRESH_EVENT, refresh);
    return () => window.removeEventListener(TEAM_REFRESH_EVENT, refresh);
  }, [workspaceSlug, refreshIndex]);

  return swr;
}
