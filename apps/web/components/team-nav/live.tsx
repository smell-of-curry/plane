/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useEffect, useRef } from "react";
import { LIVE_BASE_PATH, LIVE_BASE_URL } from "@plane/constants";
import { useTeamIndex } from "./use-team-index";
import { TEAM_REFRESH_EVENT, teamEventsUrl } from "./helpers";

type Props = {
  workspaceSlug: string;
};

export function TeamLive({ workspaceSlug }: Props) {
  const { mutate } = useTeamIndex(workspaceSlug);
  const mutateRef = useRef(mutate);
  mutateRef.current = mutate;

  useEffect(() => {
    if (!workspaceSlug || typeof window === "undefined") return;

    const revalidate = () => {
      window.dispatchEvent(new Event(TEAM_REFRESH_EVENT));
      void mutateRef.current();
    };

    const url = teamEventsUrl(workspaceSlug, LIVE_BASE_URL, LIVE_BASE_PATH, window.location.origin);
    const source = new EventSource(url, { withCredentials: true });
    let opened = false;
    let dropped = false;

    // Every subscriber shares the same index. Coalesce bursts without delaying
    // a busy room indefinitely or fetching once per visible sidebar/profile.
    let pending: number | undefined;
    const onMessage = () => {
      if (pending !== undefined) return;
      pending = window.setTimeout(() => {
        pending = undefined;
        revalidate();
      }, 100);
    };
    source.addEventListener("message", onMessage);
    source.addEventListener("open", () => {
      if (opened && dropped) revalidate();
      opened = true;
      dropped = false;
    });
    source.addEventListener("error", () => {
      dropped = true;
    });

    const onFocus = () => {
      void mutateRef.current();
      window.dispatchEvent(new Event(TEAM_REFRESH_EVENT));
    };
    window.addEventListener("focus", onFocus);

    return () => {
      window.clearTimeout(pending);
      source.removeEventListener("message", onMessage);
      source.close();
      window.removeEventListener("focus", onFocus);
    };
  }, [workspaceSlug]);

  return null;
}
