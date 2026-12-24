/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

export const TEAM_TYPING_EVENT = "team:typing";

/** Server `typing_until` is 6s; expire task runs at 7s. Local fallback matches the expire task. */
export const TYPING_TTL_MS = 7_000;

const EMPTY: string[] = [];

export type TypingView = {
  roomId: string;
  typing: string[];
  /** True after a typing fetch has been applied for this room. */
  live: boolean;
  /** Bumps when TTL should restart, including a fetch that returns the same ids. */
  stamp: number;
};

export function normalizeTyping(ids: string[] | undefined): string[] {
  if (!ids?.length) return EMPTY;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ids) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out.length ? out : EMPTY;
}

export function sameTyping(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export function seedTyping(roomId: string, initial: string[] | undefined): TypingView {
  return { roomId, typing: normalizeTyping(initial), live: false, stamp: 0 };
}

/** Room switch always reseeds. Same-room initial applies only until the first fetch. */
export function syncInitial(view: TypingView, roomId: string, initial: string[] | undefined): TypingView {
  if (view.roomId !== roomId) return seedTyping(roomId, initial);
  if (view.live || initial === undefined) return view;
  const typing = normalizeTyping(initial);
  if (sameTyping(view.typing, typing)) return view;
  return { ...view, typing, stamp: view.stamp + 1 };
}

export function applyFetchedTyping(view: TypingView, roomId: string, typing: string[]): TypingView {
  if (view.roomId !== roomId) return view;
  const next = normalizeTyping(typing);
  return { roomId, typing: next, live: true, stamp: view.stamp + 1 };
}

export function expireTypingView(view: TypingView): TypingView {
  if (view.typing.length === 0) return view;
  return { ...view, live: true, typing: EMPTY, stamp: view.stamp + 1 };
}

export type TypingFetchGate = {
  request: () => void;
  recover: () => void;
  dispose: () => void;
};

/** Latest-only: one in-flight fetch, at most one follow-up. Hidden tabs stay dirty until recover. */
export function createTypingFetchGate(opts: { hidden: () => boolean; fetch: () => Promise<void> }): TypingFetchGate {
  let inflight = false;
  let queued = false;
  let stopped = false;

  const run = () => {
    if (stopped) return;
    if (opts.hidden()) {
      queued = false;
      return;
    }
    if (inflight) {
      queued = true;
      return;
    }
    inflight = true;
    queued = false;
    void opts
      .fetch()
      .catch(() => undefined)
      .finally(() => {
        inflight = false;
        if (stopped) return;
        if (queued) run();
      });
  };

  return {
    request: run,
    recover: () => {
      if (stopped || opts.hidden()) return;
      run();
    },
    dispose: () => {
      stopped = true;
      queued = false;
    },
  };
}
