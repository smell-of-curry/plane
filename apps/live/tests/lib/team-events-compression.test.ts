/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { describe, expect, it, vi } from "vitest";

vi.mock("@/env", () => ({ env: { API_BASE_URL: "http://api.test" } }));
vi.mock("@/redis", () => ({ redisManager: { duplicateSubscriber: () => null } }));

const { isTeamEventStreamRequest } = await import("@/lib/team-events");

describe("team event compression skip", () => {
  it("skips compression when EventSource asks for text/event-stream", () => {
    expect(isTeamEventStreamRequest({ headers: { accept: "text/event-stream" }, path: "/health" })).toBe(true);
  });

  it("skips compression for the team events path even without Accept", () => {
    expect(isTeamEventStreamRequest({ headers: {}, path: "/live/team/acme/events" })).toBe(true);
    expect(isTeamEventStreamRequest({ headers: {}, originalUrl: "/team/acme/events?x=1" })).toBe(true);
  });

  it("still compresses ordinary live routes", () => {
    expect(isTeamEventStreamRequest({ headers: { accept: "application/json" }, path: "/live/health" })).toBe(false);
  });
});
