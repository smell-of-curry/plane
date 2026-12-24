/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useEffect, useRef, useState } from "react";
import { teamClient } from "./client";
import {
  TEAM_TYPING_EVENT,
  TYPING_TTL_MS,
  applyFetchedTyping,
  createTypingFetchGate,
  expireTypingView,
  seedTyping,
  syncInitial,
} from "./typing-state";

/** Active-chat typing ids. Messages supply `initial`; this hook never writes SWR. */
export function useRoomTyping(
  workspaceSlug: string,
  roomId: string,
  initial: string[] | undefined,
  snapshot: unknown
): string[] {
  const [view, setView] = useState(() => seedTyping(roomId, initial));
  const current = syncInitial(view, roomId, initial);
  if (current !== view) setView(current);

  // A fresh message page supersedes transient presence, including after send.
  // An older in-flight presence request must not restore a cleared indicator.
  const generationRef = useRef(0);
  const version = useRef(0);
  useEffect(() => {
    version.current += 1;
    setView(seedTyping(roomId, initial));
  }, [roomId, initial, snapshot]);

  useEffect(() => {
    generationRef.current += 1;
    const generation = generationRef.current;
    if (!workspaceSlug || !roomId || typeof window === "undefined") return;

    const gate = createTypingFetchGate({
      hidden: () => document.hidden,
      fetch: async () => {
        try {
          const start = version.current;
          const result = await teamClient.typing(workspaceSlug, roomId);
          if (generation !== generationRef.current || version.current !== start) return;
          setView((prev) => applyFetchedTyping(syncInitial(prev, roomId, undefined), roomId, result.typing));
        } catch {
          // Keep the last known list; the next signal retries.
        }
      },
    });

    const onTyping = () => gate.request();
    const onVisible = () => {
      if (!document.hidden) gate.recover();
    };
    window.addEventListener(TEAM_TYPING_EVENT, onTyping);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      generationRef.current += 1;
      gate.dispose();
      window.removeEventListener(TEAM_TYPING_EVENT, onTyping);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [workspaceSlug, roomId]);

  useEffect(() => {
    if (!current.typing.length || typeof window === "undefined") return;
    const id = window.setTimeout(() => {
      setView((prev) => expireTypingView(syncInitial(prev, roomId, undefined)));
    }, TYPING_TTL_MS);
    return () => window.clearTimeout(id);
  }, [current.stamp, current.typing.length, roomId]);

  return current.typing;
}
