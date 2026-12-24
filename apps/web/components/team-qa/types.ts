/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import type { TIssueServiceType } from "@plane/types";

export type ReviewProps = {
  workspaceSlug: string;
  issueId: string;
  projectId: string;
  issueServiceType: TIssueServiceType;
  disabled: boolean;
};

export type QueueItem = {
  id: string;
  identifier: string;
  project_id: string;
  name: string;
  available: boolean;
  paused: boolean;
  pending: number;
  mine: number;
  open_checks: number;
  needs_answer: boolean;
};

export type Pull = {
  role: string;
  repo: string;
  number: number;
  head: string;
  branch: string;
  url: string;
  author: string;
  state: string;
  ci: string;
  review: string;
  checks: { name: string; status: string }[];
  incomplete?: boolean;
};

export type TestStatus = "untested" | "claimed" | "partial" | "passed" | "failed" | "blocked" | "retest" | "exception";

type FileRef = { id: string; name: string; url: string };

export type Entry = {
  id: string;
  action: string;
  actor: string | null;
  at: string;
  details: Record<string, unknown>;
  file: FileRef | null;
};

export type TestCase = {
  id: string;
  action: string;
  setup: string;
  expected: string;
  platform: string;
  players: number;
  pack: string;
  save: string;
  target: string;
  tester: string | null;
  tester_id: string | null;
  requested_tester: string | null;
  status: TestStatus;
  bug: { id: string; name: string } | null;
  records: Entry[];
  previous_pass?: Entry;
};

type Run = {
  id: string;
  started: number;
  status: string;
  sha: string;
  pin: string;
  coverage: string;
  counts: { passed: number; skipped: number; failed: number };
  gaps: { name: string; status: string }[];
  artifacts: { kind: string; index: number }[];
};

type Candidate = {
  id: string;
  verified_at: string;
  server: string;
  beh: string;
  res: string;
  approved_at: string | null;
};

export type Draft = {
  replace_id?: string;
  version: string;
  baseline: string;
  target: string;
  notes: string;
  blog_url: string;
  updated_at: string;
};

export type Release = Draft & {
  changes: {
    id: string;
    feature: string;
    change: string;
    risks: string;
    screenshot: string | null;
    approved: string;
    beh: string;
    res: string;
    exceptions: number;
    superseded: boolean;
    prs: Pick<Pull, "repo" | "number" | "head" | "url">[];
  }[];
  milestones: { action: string; by: string; at: string; detail: string; current: boolean }[];
  blog: string;
  discord: string;
  discord_units: number;
  staff: string;
};

export type Build = Candidate & {
  available: boolean;
  reason: string;
  change: string;
  risks: string;
  questions: string;
  lead_asked_at?: string | null;
  prepared_at: string | null;
  superseded_at: string | null;
  approved_by: string | null;
  checks: TestCase[];
  retired: TestCase[];
  records: Entry[];
  prs: Pull[];
  resource_source: string;
  join: string;
  deployed: string;
  game_version: string;
  run: Partial<Run>;
  previous_runs: Run[];
  pins: Record<string, string>;
  release: Release | null;
  screenshot: FileRef | null;
  staff: string;
};

export type Review = {
  enabled: true;
  me: string;
  name: string;
  issue_id: string;
  can_test: boolean;
  can_manage: boolean;
  can_release: boolean;
  tracking: boolean;
  paused: boolean;
  reason: string;
  checked_at: string | null;
  history: Candidate[];
  prs: Pull[];
  build: Build | null;
  targets: { id: string; name: string }[];
  drafts: Draft[];
  summary: Partial<Record<TestStatus, number>>;
};

export type Related = {
  enabled: false;
  related: { id: string; identifier: string; name: string; prs: Pull[]; reason: string; join: string }[];
};

export type Operation = (
  action: string,
  fields?: Record<string, unknown>,
  upload?: { file: File; field: "screenshot_id" | "evidence_id" }
) => Promise<boolean>;

export type Panel = {
  review: Review;
  build: Build;
  workspaceSlug: string;
  busy: boolean;
  send: Operation;
  files: { id: string; name: string }[];
};
