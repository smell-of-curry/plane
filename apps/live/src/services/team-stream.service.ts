/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { logger } from "@plane/logger";
import { AppError } from "@/lib/errors";
import { APIService } from "@/services/api.service";

// Older slugs predate the [\w-] rule (some hold dots), so refuse only what could change an API path.
const WORKSPACE_SLUG_PATTERN = /^(?!\.{1,2}$)[^/\\?#%\p{Cc}]+$/u;
// Redis channel names from the API must be a single token: no whitespace or control bytes.
const CHANNEL_PATTERN = /^[^\s\u0000-\u001f\u007f]{1,512}$/;

export const isWorkspaceSlug = (value: unknown): value is string =>
  typeof value === "string" && WORKSPACE_SLUG_PATTERN.test(value);

export const isTeamStreamChannel = (value: unknown): value is string =>
  typeof value === "string" && CHANNEL_PATTERN.test(value);

/**
 * Asks the Plane API which Redis channel this session may watch.
 * Forwards only the session cookie to the configured internal API.
 */
export class TeamStreamService extends APIService {
  async getAuthorizedChannel(cookie: string, workspaceSlug: string): Promise<string> {
    if (!cookie) {
      throw new AppError("Authentication required", { statusCode: 401, code: "INVALID_CREDENTIALS" });
    }
    if (!isWorkspaceSlug(workspaceSlug)) {
      throw new AppError("Invalid workspace slug", { statusCode: 400, code: "INVALID_WORKSPACE_SLUG" });
    }

    try {
      const response = await this.get(`/api/workspaces/${encodeURIComponent(workspaceSlug)}/team/stream/`, {
        headers: { Cookie: cookie },
      });
      const channel = response?.data?.channel;
      if (!isTeamStreamChannel(channel)) {
        throw new AppError("Team stream channel unavailable", { statusCode: 502, code: "TEAM_STREAM_CHANNEL_INVALID" });
      }
      return channel;
    } catch (error) {
      const appError = error instanceof AppError ? error : new AppError(error);
      if (appError.code !== "TEAM_STREAM_CHANNEL_INVALID") {
        logger.error("TEAM_STREAM: channel lookup failed");
      }
      throw appError;
    }
  }
}
