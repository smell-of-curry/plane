/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  TYPING_TTL_MS,
  applyFetchedTyping,
  createTypingFetchGate,
  expireTypingView,
  normalizeTyping,
  seedTyping,
  syncInitial,
} from "./typing-state.ts";

test("normalize drops blanks and duplicates and keeps server order", () => {
  assert.deepEqual(normalizeTyping(undefined), []);
  assert.deepEqual(normalizeTyping([]), []);
  assert.deepEqual(normalizeTyping(["ada", "", "bea", "ada"]), ["ada", "bea"]);
});

test("messages initial seeds a room and later same-room initial fills in before any fetch", () => {
  const empty = seedTyping("room-a", undefined);
  assert.deepEqual(empty.typing, []);
  assert.equal(empty.live, false);

  const loaded = syncInitial(empty, "room-a", ["ada"]);
  assert.deepEqual(loaded.typing, ["ada"]);
  assert.equal(loaded.live, false);
  assert.equal(loaded.stamp, empty.stamp + 1);

  const same = syncInitial(loaded, "room-a", ["ada"]);
  assert.equal(same, loaded);
});

test("room switch reseeds from the new initial and ignores the previous room list", () => {
  const live = applyFetchedTyping(seedTyping("room-a", ["ada"]), "room-a", ["ada", "bea"]);
  const switched = syncInitial(live, "room-b", ["cam"]);
  assert.equal(switched.roomId, "room-b");
  assert.deepEqual(switched.typing, ["cam"]);
  assert.equal(switched.live, false);

  const staleFetch = applyFetchedTyping(switched, "room-a", ["ada"]);
  assert.equal(staleFetch, switched);
});

test("after a fetch, stale messages initial cannot overwrite the live list", () => {
  const live = applyFetchedTyping(seedTyping("room-a", ["ada"]), "room-a", ["bea"]);
  const stale = syncInitial(live, "room-a", ["ada"]);
  assert.equal(stale, live);
  assert.deepEqual(stale.typing, ["bea"]);
});

test("a fetch restarts TTL even when the id list is unchanged", () => {
  const first = applyFetchedTyping(seedTyping("room-a", ["ada"]), "room-a", ["ada"]);
  const again = applyFetchedTyping(first, "room-a", ["ada"]);
  assert.equal(again.stamp, first.stamp + 1);
  assert.deepEqual(again.typing, ["ada"]);
});

test("local TTL clears typists and empty expiry is a no-op", () => {
  assert.equal(TYPING_TTL_MS, 7_000);
  const live = applyFetchedTyping(seedTyping("room-a", ["ada"]), "room-a", ["ada"]);
  const expired = expireTypingView(live);
  assert.deepEqual(expired.typing, []);
  assert.equal(expireTypingView(expired), expired);
});

function deferred() {
  let resolve;
  const promise = new Promise((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

test("overlapping typing signals coalesce to one follow-up fetch", async () => {
  const calls = [];
  const waits = [];
  const gate = createTypingFetchGate({
    hidden: () => false,
    fetch: () => {
      const wait = deferred();
      calls.push(wait);
      waits.push(wait);
      return wait.promise;
    },
  });

  gate.request();
  gate.request();
  gate.request();
  assert.equal(calls.length, 1);
  waits[0].resolve();
  await waits[0].promise;
  await Promise.resolve();
  assert.equal(calls.length, 2);
  waits[1].resolve();
  await waits[1].promise;
  await Promise.resolve();
  assert.equal(calls.length, 2);
  gate.dispose();
});

test("hidden tabs skip fetch until recover, then catch up once", async () => {
  let hidden = true;
  let fetches = 0;
  const gate = createTypingFetchGate({
    hidden: () => hidden,
    fetch: async () => {
      fetches += 1;
    },
  });

  gate.request();
  gate.request();
  gate.recover();
  assert.equal(fetches, 0);

  hidden = false;
  gate.recover();
  await Promise.resolve();
  assert.equal(fetches, 1);
  gate.dispose();
});

test("dispose drops a queued follow-up after the in-flight fetch", async () => {
  const wait = deferred();
  let fetches = 0;
  const gate = createTypingFetchGate({
    hidden: () => false,
    fetch: () => {
      fetches += 1;
      return wait.promise;
    },
  });

  gate.request();
  gate.request();
  gate.dispose();
  wait.resolve();
  await wait.promise;
  await Promise.resolve();
  assert.equal(fetches, 1);
});

test("a stale message snapshot cannot reseed expired typing", () => {
  const expired = expireTypingView(seedTyping("a", ["ada"]));
  assert.deepEqual(syncInitial(expired, "a", ["ada"]).typing, []);
});
