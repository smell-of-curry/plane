/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useEffect, useRef } from "react";
import { LIVE_BASE_PATH, LIVE_BASE_URL } from "@plane/constants";
import { useTeamIndex } from "./use-team-index";
import { TEAM_REFRESH_EVENT, teamEventsUrl } from "./helpers";
import { createTeamLiveRefresh } from "./live-refresh";

type Props = {
  workspaceSlug: string;
};

export function TeamLive({ workspaceSlug }: Props) {
  const { mutate, refreshWork } = useTeamIndex(workspaceSlug);
  const mutateRef = useRef(mutate);
  mutateRef.current = mutate;
  const workRef = useRef(refreshWork);
  workRef.current = refreshWork;

  useEffect(() => {
    if (!workspaceSlug || typeof window === "undefined") return;

    // One refresh for the shared index and its subscribers, including focus recovery.
    const revalidate = () => {
      void workRef.current();
      window.dispatchEvent(new Event(TEAM_REFRESH_EVENT));
      void mutateRef.current();
    };

    const refresh = createTeamLiveRefresh({
      hidden: () => document.hidden,
      refresh: revalidate,
      read: () => void mutateRef.current(),
      chat: () => {
        window.dispatchEvent(new Event("team:chat"));
        void mutateRef.current();
      },
      // Desktop notifications depend on unread deltas even while the tab is hidden.
      // Keep the index live without refetching feed, profile and QA subscribers.
      canNotify: () => "Notification" in window && Notification.permission === "granted",
      background: () => void mutateRef.current(),
      setTimer: (fn, ms) => window.setTimeout(fn, ms),
      clearTimer: (id) => window.clearTimeout(id),
    });

    const url = teamEventsUrl(workspaceSlug, LIVE_BASE_URL, LIVE_BASE_PATH, window.location.origin);
    const source = new EventSource(`${url}?signals=1`, { withCredentials: true });
    let opened = false;
    let dropped = false;

    const onMessage = (event: MessageEvent) => {
      if (event.data === "team:typing") {
        window.dispatchEvent(new Event("team:typing"));
      } else if (event.data === "team:chat") {
        refresh.request("chat");
      } else if (event.data === "team:read") {
        refresh.request("read");
      } else {
        refresh.request();
      }
    };
    source.addEventListener("message", onMessage);
    source.addEventListener("open", () => {
      if (opened && dropped) refresh.request();
      opened = true;
      dropped = false;
    });
    source.addEventListener("error", () => {
      dropped = true;
    });

    // Acknowledge local writes through the same queue as their SSE echo.
    // A disconnected tab still refreshes after its own writes.
    const onLocal = (event: Event) => {
      if (!(event instanceof CustomEvent) || event.detail?.slug !== workspaceSlug) return;
      event.preventDefault();
      refresh.request(event.detail.kind);
    };
    window.addEventListener("team:local", onLocal);
    const onFocus = () => refresh.request();
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) refresh.recover();
    };
    const onVisibility = () => {
      if (document.hidden) refresh.request();
      else refresh.recover();
    };
    window.addEventListener("focus", onFocus);
    window.addEventListener("pageshow", onPageShow);
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      refresh.dispose();
      window.removeEventListener("team:local", onLocal);
      source.removeEventListener("message", onMessage);
      source.close();
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("pageshow", onPageShow);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [workspaceSlug]);

  return null;
}
