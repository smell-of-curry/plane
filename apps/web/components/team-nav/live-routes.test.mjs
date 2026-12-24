/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { teamEventsUrl } from "./helpers.ts";

test("the Pages socket and team stream use the proxy's live mount even without Docker build args", async () => {
  const original = process.env.VITE_LIVE_BASE_PATH;
  try {
    for (const [setting, mount] of [
      [undefined, "/live"],
      ["", "/live"],
      ["/live/", "/live"],
      ["/custom/live/", "/custom/live"],
    ]) {
      if (setting === undefined) delete process.env.VITE_LIVE_BASE_PATH;
      else process.env.VITE_LIVE_BASE_PATH = setting;

      const { LIVE_BASE_PATH } = await import(
        `../../../../packages/constants/src/endpoints.ts?case=${encodeURIComponent(String(setting))}`
      );
      assert.equal(`${LIVE_BASE_PATH}/collaboration`, `${mount}/collaboration`);
      assert.equal(
        teamEventsUrl("acme", "", LIVE_BASE_PATH, "https://plane.example"),
        `https://plane.example${mount}/team/acme/events`
      );
    }
  } finally {
    if (original === undefined) delete process.env.VITE_LIVE_BASE_PATH;
    else process.env.VITE_LIVE_BASE_PATH = original;
  }
});
