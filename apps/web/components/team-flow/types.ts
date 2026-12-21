/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

export type StepLinks = {
  key: string;
  blocked_by: string[];
  relates_to: string[];
  independent: boolean;
};

export type Stage = {
  key: string;
  name: string;
  description: string;
  source: string | null;
  owner_id: string | null;
  owner: string | null;
  role: string | null;
};

export type Presets = {
  templates: {
    key: string;
    name: string;
    steps: StepLinks[];
    brief?: Partial<Pick<Brief, "acceptance" | "requirements" | "sources">>;
  }[];
  stages: Stage[];
  owners: { id: string; name: string }[];
  repositories: Record<string, string>;
  qa: string;
};

export type StageDraft = StepLinks & {
  name: string;
  owner_id?: string | null;
  description: string;
};

export type TemplateDraft = {
  template: string;
  request_id: string;
  steps: StageDraft[];
  acceptance: string;
  sources: string;
  requirements: string;
  repositories: string[];
  qa: string;
};

export type Brief = {
  version: number;
  outcome: string;
  requirements: string;
  acceptance: string;
  decisions: string;
  questions: string;
  sources: string;
};

export type WorkflowAction = "pause" | "resume" | "takeover" | "cancel" | "independent";

export type FlowDetail = {
  brief: Brief;
  versions: { version: number; created_at: string; actor__display_name: string | null }[];
  plan: { id: string; name: string; sequence_id: number; brief: Brief } | null;
  can_edit: boolean;
  can_control: boolean;
  step: {
    module_id: string;
    module_name: string;
    key: string;
    status:
      | "idle"
      | "held"
      | "queued"
      | "running"
      | "waiting"
      | "delivered"
      | "paused"
      | "cancelled"
      | "manual"
      | "failed";
    role: string;
    agent_id: string | null;
    agent: string | null;
    assigned: boolean;
    independent: boolean;
    summary: string;
    repositories: string[];
    qa: string;
    blockers: string[];
    history: { created_at: string; action: string; summary: string; actor_id: string | null; run_id: string | null }[];
  } | null;
};

export type AdoptionPreview =
  | {
      available: false;
      registered?: boolean;
    }
  | {
      available: true;
      review?: string;
      template: string;
      status: string;
      ready: boolean;
      brief: Brief;
      reasons: string[];
      issues: {
        key: string;
        id: string;
        name: string;
        sequence_id: number;
        state: string;
        owners: string[];
        candidate: string | null;
        files: number;
        links: number;
      }[];
      links: { from: string; to: string; kind: "blocked_by" | "relates_to" }[];
      repositories: string[];
    };
