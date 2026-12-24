/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { createContext, useContext } from "react";
import useSWR from "swr";
import { teamNavService } from "./api";
import { teamIndexKey } from "./helpers";
import type { TTeamIndex } from "./types";

// Settings and account pages can use the same key without mounting TeamLive.
export const LiveWorkspace = createContext<string | undefined>(undefined);

export function useTeamIndex(workspaceSlug: string | undefined) {
  const live = useContext(LiveWorkspace);
  const key = workspaceSlug ? teamIndexKey(workspaceSlug) : null;
  const swr = useSWR<TTeamIndex>(key, () => teamNavService.getIndex(workspaceSlug as string), {
    revalidateOnFocus: live !== workspaceSlug, // TeamLive coalesces focus and stream recovery.
    revalidateOnReconnect: true,
  });

  return swr;
}
