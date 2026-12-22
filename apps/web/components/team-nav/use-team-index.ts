/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import useSWR from "swr";
import { teamNavService } from "./api";
import { teamIndexKey } from "./helpers";
import type { TTeamIndex } from "./types";

export function useTeamIndex(workspaceSlug: string | undefined) {
  const key = workspaceSlug ? teamIndexKey(workspaceSlug) : null;
  const swr = useSWR<TTeamIndex>(key, () => teamNavService.getIndex(workspaceSlug as string), {
    revalidateOnFocus: true,
    revalidateOnReconnect: true,
  });

  return swr;
}
