/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

export const TEAM_LIVE_REFRESH_MS = 48;

type TimerId = number;
type RefreshKind = "read" | "chat" | "full";

export type TeamLiveRefresh = {
  request: (kind?: RefreshKind) => void;
  recover: () => void;
  dispose: () => void;
};

/** Coalesce live/focus/visibility bursts. Hidden tabs stay dirty until recover. */
export function createTeamLiveRefresh(opts: {
  hidden: () => boolean;
  refresh: () => void;
  read?: () => void;
  chat?: () => void;
  background?: () => void;
  canNotify?: () => boolean;
  setTimer: (fn: () => void, ms: number) => TimerId;
  clearTimer: (id: TimerId) => void;
  delayMs?: number;
}): TeamLiveRefresh {
  const delayMs = opts.delayMs ?? TEAM_LIVE_REFRESH_MS;
  let timer: TimerId | undefined;
  let stopped = false;
  let full = false;
  let chat = false;

  const clear = () => {
    if (timer === undefined) return;
    opts.clearTimer(timer);
    timer = undefined;
  };

  const flush = () => {
    timer = undefined;
    if (stopped) return;
    const action = full ? opts.refresh : chat ? (opts.chat ?? opts.refresh) : (opts.read ?? opts.refresh);
    chat = false;
    full = false;
    if (!opts.hidden()) action();
    else if (opts.canNotify?.()) opts.background?.();
  };

  const schedule = (kind: RefreshKind = "full") => {
    if (kind === "full") full = true;
    if (kind === "chat") chat = true;
    if (stopped) return;
    if (opts.hidden() && !opts.canNotify?.()) {
      clear();
      return;
    }
    if (timer !== undefined) return;
    timer = opts.setTimer(flush, delayMs);
  };

  return {
    request: schedule,
    recover: () => {
      if (stopped || opts.hidden()) return;
      // Always recover on show: SSE may have stalled with no message or error.
      schedule();
    },
    dispose: () => {
      stopped = true;
      clear();
    },
  };
}
