/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { TEAM_LIVE_REFRESH_MS, createTeamLiveRefresh } from "./live-refresh.ts";

const here = dirname(fileURLToPath(import.meta.url));

function harness(startHidden = false, notifications = false) {
  let hidden = startHidden;
  let nextId = 1;
  const timers = new Map();
  const calls = [];
  const live = createTeamLiveRefresh({
    hidden: () => hidden,
    refresh: () => calls.push("refresh"),
    background: () => calls.push("unread"),
    canNotify: () => notifications,
    setTimer: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimer: (id) => {
      timers.delete(id);
    },
  });
  const flushTimers = () => {
    const pending = [...timers.values()];
    timers.clear();
    for (const timer of pending) timer.fn();
  };
  return {
    live,
    calls,
    timers,
    flushTimers,
    setHidden: (value) => {
      hidden = value;
    },
  };
}

test("visible bursts coalesce to one refresh after the delay", () => {
  const { live, calls, timers, flushTimers } = harness();
  live.request();
  live.request();
  live.recover();
  assert.equal(timers.size, 1);
  assert.equal([...timers.values()][0].ms, TEAM_LIVE_REFRESH_MS);
  assert.deepEqual(calls, []);
  flushTimers();
  assert.deepEqual(calls, ["refresh"]);
});

test("hidden requests skip index refresh and child fanout until recover", () => {
  const { live, calls, timers, flushTimers, setHidden } = harness(true);
  live.request();
  live.request();
  live.recover();
  assert.equal(timers.size, 0);
  assert.deepEqual(calls, []);
  setHidden(false);
  live.recover();
  flushTimers();
  assert.deepEqual(calls, ["refresh"]);
});

test("hiding before flush cancels the pending refresh", () => {
  const { live, calls, timers, flushTimers, setHidden } = harness();
  live.request();
  assert.equal(timers.size, 1);
  setHidden(true);
  live.request();
  assert.equal(timers.size, 0);
  flushTimers();
  assert.deepEqual(calls, []);
  setHidden(false);
  live.recover();
  flushTimers();
  assert.deepEqual(calls, ["refresh"]);
});

test("flush while hidden stays dirty and recover refreshes once", () => {
  const { live, calls, flushTimers, setHidden } = harness();
  live.request();
  setHidden(true);
  flushTimers();
  assert.deepEqual(calls, []);
  setHidden(false);
  live.recover();
  live.recover();
  flushTimers();
  assert.deepEqual(calls, ["refresh"]);
});

test("dispose cancels pending work and ignores later requests", () => {
  const { live, calls, timers, flushTimers } = harness();
  live.request();
  live.dispose();
  assert.equal(timers.size, 0);
  live.request();
  live.recover();
  flushTimers();
  assert.deepEqual(calls, []);
});

test("a later visible burst can refresh again after flush", () => {
  const { live, calls, flushTimers } = harness();
  live.request();
  flushTimers();
  live.request();
  flushTimers();
  assert.deepEqual(calls, ["refresh", "refresh"]);
});

test("TeamLive wires coalesced hidden-safe recovery and keeps cleanup", () => {
  const live = readFileSync(join(here, "live.tsx"), "utf8");
  assert.match(live, /createTeamLiveRefresh/);
  assert.match(live, /document\.hidden/);
  assert.match(live, /addEventListener\("focus"/);
  assert.match(live, /addEventListener\("pageshow"/);
  assert.match(live, /addEventListener\("visibilitychange"/);
  assert.match(live, /event\.persisted/);
  assert.match(live, /mutateRef\.current\(\)/);
  assert.match(live, /TEAM_REFRESH_EVENT/);
  assert.match(live, /refresh\.dispose\(\)/);
  assert.match(live, /source\.close\(\)/);
  assert.match(live, /removeEventListener\("focus"/);
  assert.match(live, /removeEventListener\("pageshow"/);
  assert.match(live, /removeEventListener\("visibilitychange"/);
});

test("desktop alerts keep receiving unread deltas in a hidden tab without refetching the whole page", () => {
  const { live, calls, flushTimers, setHidden } = harness(true, true);
  live.request();
  live.request();
  flushTimers();
  assert.deepEqual(calls, ["unread"]);
  setHidden(false);
  live.recover();
  flushTimers();
  assert.deepEqual(calls, ["unread", "refresh"]);
});

test("read signals only refresh the index and never downgrade a pending full refresh", () => {
  let pending;
  const calls = [];
  const live = createTeamLiveRefresh({
    hidden: () => false,
    refresh: () => calls.push("full"),
    read: () => calls.push("read"),
    setTimer: (fn) => {
      pending = fn;
      return 1;
    },
    clearTimer: () => {},
  });
  live.request("read");
  live.request("read");
  pending();
  live.request("read");
  live.request();
  live.request("read");
  pending();
  assert.deepEqual(calls, ["read", "full"]);
});

test("a local chat write and its live echo share one refresh and keep full invalidations", () => {
  let flush;
  const calls = [];
  const gate = createTeamLiveRefresh({
    hidden: () => false,
    refresh: () => calls.push("full"),
    chat: () => calls.push("chat"),
    read: () => calls.push("read"),
    setTimer: (fn) => {
      flush = fn;
      return 1;
    },
    clearTimer: () => {},
  });
  gate.request("chat");
  gate.request("read");
  gate.request("chat");
  flush();
  gate.request();
  gate.request("chat");
  flush();
  assert.deepEqual(calls, ["chat", "full"]);
});
