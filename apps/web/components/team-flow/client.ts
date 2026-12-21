/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { API_BASE_URL } from "@plane/constants";
import { APIService } from "@/services/api.service";
import type { AdoptionPreview, Brief, FlowDetail, Presets, WorkflowAction } from "./types";

export function flowPath(slug: string, projectId: string, issueId?: string) {
  const root = `/api/workspaces/${slug}/team/flow/projects/${projectId}/`;
  return issueId ? `${root}issues/${issueId}/` : `${root}templates/`;
}

class FlowService extends APIService {
  constructor() {
    super(API_BASE_URL);
  }

  async templates(url: string): Promise<Presets> {
    return (await this.get(url)).data;
  }

  async adoption(url: string): Promise<AdoptionPreview> {
    return (await this.get(url)).data;
  }

  async adopt(url: string, review: string, requestId: string, agents: string[], repositories: string[]) {
    await this.post(url, { review, request_id: requestId, agents, repositories, confirm: true });
  }

  async detail(url: string): Promise<FlowDetail> {
    return (await this.get(url)).data;
  }

  async revision(url: string, version: number): Promise<Brief> {
    return (await this.get(url, { params: { version } })).data.brief;
  }

  async saveBrief(url: string, brief: Brief): Promise<FlowDetail> {
    return (await this.patch(url, brief)).data;
  }

  async control(url: string, action: WorkflowAction): Promise<FlowDetail> {
    return (await this.post(url, { action })).data;
  }
}

export const flowService = new FlowService();
