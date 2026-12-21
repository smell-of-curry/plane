/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/env", () => ({ env: { API_BASE_URL: "http://api.test" } }));

const { TeamStreamService } = await import("@/services/team-stream.service");
const { AppError } = await import("@/lib/errors");

describe("TeamStreamService.getAuthorizedChannel", () => {
  const service = new TeamStreamService();
  const get = vi.spyOn(service, "get");

  beforeEach(() => {
    get.mockReset();
  });

  it("forwards only the session cookie to the workspace team stream API", async () => {
    get.mockResolvedValue({ data: { channel: "team:ws:abc" } } as never);

    await expect(service.getAuthorizedChannel("session-id=abc", "my-ws")).resolves.toBe("team:ws:abc");
    expect(get).toHaveBeenCalledWith("/api/workspaces/my-ws/team/stream/", { headers: { Cookie: "session-id=abc" } });
  });

  it("encodes the workspace slug in the API path", async () => {
    get.mockResolvedValue({ data: { channel: "team:ws:abc" } } as never);

    await service.getAuthorizedChannel("session-id=abc", "my.ws");
    expect(get).toHaveBeenCalledWith("/api/workspaces/my.ws/team/stream/", { headers: { Cookie: "session-id=abc" } });
  });

  it.each(["", "..", "a/b", "a?b", "a#b", "a%2f"])("refuses the slug %j without asking the API", async (slug) => {
    await expect(service.getAuthorizedChannel("session-id=abc", slug)).rejects.toMatchObject({
      statusCode: 400,
      code: "INVALID_WORKSPACE_SLUG",
    });
    expect(get).not.toHaveBeenCalled();
  });

  it("refuses a missing cookie without asking the API", async () => {
    await expect(service.getAuthorizedChannel("", "my-ws")).rejects.toMatchObject({
      statusCode: 401,
      code: "INVALID_CREDENTIALS",
    });
    expect(get).not.toHaveBeenCalled();
  });

  it.each([undefined, "", "has space", "line\nbreak", 12])("refuses the channel %j", async (channel) => {
    get.mockResolvedValue({ data: { channel } } as never);
    await expect(service.getAuthorizedChannel("session-id=abc", "my-ws")).rejects.toMatchObject({
      statusCode: 502,
      code: "TEAM_STREAM_CHANNEL_INVALID",
    });
  });

  it("propagates an API refusal", async () => {
    get.mockRejectedValue(new AppError("no", { statusCode: 403 }));
    await expect(service.getAuthorizedChannel("session-id=abc", "my-ws")).rejects.toMatchObject({ statusCode: 403 });
  });
});
