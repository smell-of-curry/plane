/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

// The public API is shared with the web client. Native package builds run independently of the web monorepo.
export type Project = { id: string; name: string; identifier: string };
export type Person = {
  id: string;
  name: string;
  avatar: string | null;
  role: string;
  team: string;
  skills: string;
  focus: string;
  availability: string;
  timezone: string;
  backup: string;
  automated: boolean;
  owner: string;
  permissions: string;
  paused: boolean;
  projects: string[];
};

export type Room = {
  id: string;
  name: string;
  kind: "direct" | "group" | "project" | "issue";
  project_id: string | null;
  issue_id: string | null;
  members: string[];
  can_manage?: boolean;
  pinned: boolean;
  muted: boolean;
  unread: number;
  updated_at: string;
  preview: string;
  has_messages?: boolean;
  working: string[];
  typing: string[];
};

export type SidebarOrder = { sections?: string[]; people: string[]; groups: string[]; pins: string[] };

export type TeamRequest = {
  read?: boolean;
  id: string;
  room_id: string;
  message_id: number;
  author_id: string;
  recipient_id: string;
  text: string;
  created_at: string;
  kind: string;
  issue_id: string | null;
};

export type Preferences = { email: boolean; push: boolean; digest: boolean; quiet_start: string; quiet_end: string };
export type Team = {
  me: string;
  admin: boolean;
  people: Person[];
  projects: Project[];
  rooms: Room[];
  requests: TeamRequest[];
  alerts?: { id: string; project_id: string; issue_id: string; kind: string; text: string; created_at: string }[];
  preferences: Preferences;
  sidebar?: SidebarOrder;
};
export type Item = { id: string; name: string; identifier: string; project_id: string; state: string };
export type Post = {
  id: string;
  author_id: string;
  project_id: string;
  text: string;
  created_at: string;
  kind: string;
  item: Item | null;
  room_id: string | null;
  message_id: number | null;
};
export type Profile = { person: Person; work: Item[]; activity: Post[] };
export type Feed = { posts: Post[]; last_visit: string | null };
export type SharedFile = { id: string; name: string; url: string; type: string; size: number };
export type Message = {
  id: number;
  room_id: string;
  author_id: string;
  text: string;
  created_at: string;
  edited_at: string | null;
  deleted: boolean;
  parent_id: number | null;
  mentions: string[];
  reactions: Record<string, string[]>;
  files: SharedFile[];
  item: Item | null;
  request: TeamRequest | null;
};
export type History = { room: Room; messages: Message[]; more: boolean };
export type PendingFile = { name: string; type: string; uri: string; size: number };
export type Outgoing = {
  text: string;
  client_id: string;
  parent_id?: number;
  mentions: string[];
  files: PendingFile[];
  request?: "question" | "asset" | "review" | "decision";
  recipient_id?: string;
};
// An interrupted send stays separate from the next draft until it is confirmed.
export type LocalDraft = Outgoing & { unsent?: Outgoing };
export type State = { id: string; name: string; sequence: number; color: string; group: string };
export type Module = {
  id: string;
  name: string;
  status: string;
  completed_issues?: number;
  total_issues?: number;
};
export type Issue = {
  id: string;
  project_id: string;
  sequence_id: number;
  name: string;
  description_html?: string;
  state_id: string | null;
  module_ids: string[] | null;
  cycle_id?: string | null;
  assignee_ids: string[];
  priority: string;
  target_date?: string;
  updated_at: string;
};
export type IssuePage = { results: Issue[]; next_page_results: boolean; next_cursor: string };
export type IssueFile = { id: string; asset_url: string; attributes: { name: string; size: number; type?: string } };
export type Brief = {
  version: number;
  outcome: string;
  acceptance: string;
  decisions: string;
  questions: string;
  requirements: string;
  sources: string;
};
export type Flow = {
  brief: Brief;
  plan: { id: string; name: string; brief: Brief } | null;
  step: {
    key: string;
    status: string;
    blockers: (string | { text?: string; title?: string })[];
    summary: string;
    role: string;
    agent: string | null;
    module_name: string;
    history: { created_at: string; action: string; summary: string }[];
  } | null;
  can_control: boolean;
  can_edit: boolean;
};
export type ReviewSummary = {
  identifier?: string;
  id: string;
  project_id: string;
  name: string;
  available: boolean;
  pending: number;
  needs_answer?: boolean;
};
export type Release = {
  id: string;
  version: string;
  updated_at: string;
  target: string;
  baseline: string;
  notes: string;
  changes: {
    id: string;
    feature: string;
    change: string;
    risks: string;
    exceptions: number;
    superseded: boolean;
    prs: { repo: string; number: number; head: string }[];
  }[];
  milestones: { action: string; by: string | null; at: string; detail: string; current: boolean }[];
};
export type Check = {
  id: string;
  action: string;
  expected: string;
  setup: string;
  platform: string;
  players: number;
  pack?: string;
  save?: string;
  status: "untested" | "claimed" | "partial" | "passed" | "failed" | "blocked" | "retest" | "exception";
  tester_id: string | null;
  tester: string | null;
  records: {
    id: string;
    action: string;
    actor: string | null;
    at: string;
    details: Record<string, string>;
    file: { id: string; name: string; url: string } | null;
  }[];
  bug: { id: string; name: string } | null;
};
export type ReviewRecord = {
  action: string;
  actor: string | null;
  at: string;
  details: Record<string, unknown>;
};
export type Review = {
  enabled: boolean;
  related?: { id: string; name: string; identifier: string }[];
  reason?: string;
  history: { id: string; server: string; beh: string; res: string; verified_at: string; approved_at: string | null }[];
  issue_id: string;
  name: string;
  can_test: boolean;
  can_manage: boolean;
  can_release: boolean;
  build: {
    id: string;
    server: string;
    join: string;
    available: boolean;
    reason: string;
    beh: string;
    res: string;
    change: string;
    risks: string;
    questions: string;
    lead_asked_at?: string | null;
    prs?: { role: string; ci: string }[];
    records?: ReviewRecord[];
    approved_at: string | null;
    approved_by: string | null;
    superseded_at: string | null;
    release: Release | null;
    checks: Check[];
  } | null;
};
