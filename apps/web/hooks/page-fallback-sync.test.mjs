/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { needsPageWrite, pageSyncQueue } from "./page-fallback-sync.ts";

test("unchanged pages skip writes while changes, deletions and initial conversion persist", () => {
  const remote = Uint8Array.of(1, 2, 3);
  assert.equal(needsPageWrite(remote, remote.slice()), false);
  assert.equal(needsPageWrite(remote, Uint8Array.of(1, 2, 4)), true);
  assert.equal(needsPageWrite(remote, remote.slice(1)), true);
  assert.equal(needsPageWrite(new Uint8Array(), remote), true);
});

test("overlapping manual and timed saves serialize, keep the latest edit and recover after failure", async () => {
  const run = pageSyncQueue();
  const events = [];
  let release;
  const first = run(async () => {
    await new Promise((resolve) => { release = resolve; });
    events.push("first");
  });
  await run(async () => events.push("stale"));
  await run(async () => events.push("latest"));
  assert.deepEqual(events, []);
  release();
  await first;
  assert.deepEqual(events, ["first", "latest"]);
  await assert.rejects(run(async () => { throw Error("offline"); }));
  await run(async () => events.push("retry"));
  assert.equal(events.at(-1), "retry");
});
