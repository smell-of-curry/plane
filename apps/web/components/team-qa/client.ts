/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useEffect } from "react";
import { API_BASE_URL } from "@plane/constants";
import { TEAM_REFRESH_EVENT } from "@/components/team/helpers";
import { APIService } from "@/services/api.service";
import type { QueueItem, Related, Review } from "./types";

export const qaPath = (slug: string, issueId?: string) =>
  `/api/workspaces/${slug}/team/qa/${issueId ? issueId + "/" : ""}`;

class ReviewService extends APIService {
  async list(url: string): Promise<QueueItem[]> {
    return (await this.get(url)).data;
  }

  async review(url: string, build?: string): Promise<Review | Related> {
    return (await this.get(url, { params: build ? { build } : {} })).data;
  }

  async action(url: string, data: Record<string, unknown>): Promise<Review> {
    return (await this.post(url, data)).data;
  }
}

export const qaClient = new ReviewService(API_BASE_URL);

// The team socket carries an invalidation only. Always re-read with this user's current permissions.
export function useReviewRefresh(revalidate: () => Promise<unknown>) {
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = () => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        void revalidate();
      }, 750);
    };
    window.addEventListener(TEAM_REFRESH_EVENT, refresh);
    return () => {
      window.removeEventListener(TEAM_REFRESH_EVENT, refresh);
      if (timer) clearTimeout(timer);
    };
  }, [revalidate]);
}
