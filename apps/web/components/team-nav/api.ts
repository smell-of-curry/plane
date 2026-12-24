/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { API_BASE_URL } from "@plane/constants";
import { APIService } from "@/services/api.service";
import type { SidebarOrder, SidebarPatch, TTeamFeed, TTeamIndex, TTeamPost } from "./types";

class TeamNavService extends APIService {
  constructor() {
    super(API_BASE_URL);
  }

  async getIndex(workspaceSlug: string): Promise<TTeamIndex> {
    return this.get(`/api/workspaces/${workspaceSlug}/team/index/`)
      .then((response) => response?.data)
      .catch((error) => {
        throw error?.response?.data ?? error;
      });
  }

  async saveSidebar(workspaceSlug: string, data: SidebarPatch): Promise<SidebarOrder> {
    return this.post(`/api/workspaces/${workspaceSlug}/team/sidebar/`, data).then((response) => response.data);
  }

  async getFeed(workspaceSlug: string): Promise<TTeamFeed> {
    return this.get(`/api/workspaces/${workspaceSlug}/team/feed/`)
      .then((response) => response?.data)
      .catch((error) => {
        throw error?.response?.data ?? error;
      });
  }

  async postFeed(workspaceSlug: string, data: { text: string; project_id: string }): Promise<TTeamPost> {
    return this.post(`/api/workspaces/${workspaceSlug}/team/feed/`, data)
      .then((response) => response?.data)
      .catch((error) => {
        throw error?.response?.data ?? error;
      });
  }

  async markFeedSeen(workspaceSlug: string): Promise<void> {
    return this.post(`/api/workspaces/${workspaceSlug}/team/feed/`, { seen: true })
      .then(() => undefined)
      .catch((error) => {
        throw error?.response?.data ?? error;
      });
  }

  async acknowledgeAlert(workspaceSlug: string, alertId: string): Promise<void> {
    return this.post(`/api/workspaces/${workspaceSlug}/team/alerts/${alertId}/`, {})
      .then(() => undefined)
      .catch((error) => {
        throw error?.response?.data ?? error;
      });
  }

  async markAllNotificationsRead(workspaceSlug: string): Promise<void> {
    return this.post(`/api/workspaces/${workspaceSlug}/team/notifications/read/`, {})
      .then(() => undefined)
      .catch((error) => {
        throw error?.response?.data ?? error;
      });
  }
}

export const teamNavService = new TeamNavService();

export function teamErrorDetail(error: unknown): string {
  if (
    error &&
    typeof error === "object" &&
    "detail" in error &&
    typeof (error as { detail: unknown }).detail === "string"
  ) {
    return (error as { detail: string }).detail;
  }
  return "Unable to load team.";
}
