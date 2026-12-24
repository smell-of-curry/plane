/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

export const TEAM_LIVE_REFRESH_MS = 100;

type TimerId = number;

export type TeamLiveRefresh = {
  request: () => void;
  recover: () => void;
  dispose: () => void;
};

/** Coalesce live/focus/visibility bursts. Hidden tabs stay dirty until recover. */
export function createTeamLiveRefresh(opts: {
  hidden: () => boolean;
  refresh: () => void;
  background?: () => void;
  canNotify?: () => boolean;
  setTimer: (fn: () => void, ms: number) => TimerId;
  clearTimer: (id: TimerId) => void;
  delayMs?: number;
}): TeamLiveRefresh {
  const delayMs = opts.delayMs ?? TEAM_LIVE_REFRESH_MS;
  let timer: TimerId | undefined;
  let stopped = false;

  const clear = () => {
    if (timer === undefined) return;
    opts.clearTimer(timer);
    timer = undefined;
  };

  const flush = () => {
    timer = undefined;
    if (stopped) return;
    if (!opts.hidden()) opts.refresh();
    else if (opts.canNotify?.()) opts.background?.();
  };

  const schedule = () => {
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
