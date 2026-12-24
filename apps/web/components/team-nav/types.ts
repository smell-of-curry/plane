/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

export type AgentTask = TTeamItem & {
  project: string;
  updated_at?: string;
  status:
    | "running"
    | "recovering"
    | "waiting"
    | "queued"
    | "assigned"
    | "held"
    | "delivered"
    | "paused"
    | "failed"
    | "manual";
};

export type AgentActivity = Pick<AgentTask, "identifier" | "updated_at" | "status">;

export type AgentRun = Pick<AgentTask, "identifier" | "name" | "project" | "state" | "updated_at"> & {
  status: "pending" | "running" | "completed" | "failed" | "cancelled";
};

export type TTeamPerson = {
  work?: AgentTask[];
  qa?: AgentActivity[];
  questions?: AgentActivity[];
  runs?: AgentRun[];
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
  devices?: string[];
  automated: boolean;
  owner: string;
  permissions: string;
  paused: boolean;
  projects: string[];
};

export type TTeamRoomKind = "direct" | "group" | "project" | "issue";

export type TTeamRoom = {
  id: string;
  name: string;
  kind: TTeamRoomKind;
  project_id: string | null;
  issue_id: string | null;
  members: string[];
  pinned: boolean;
  muted: boolean;
  unread: number;
  updated_at: string;
  preview: string;
  has_messages?: boolean;
  last_message_id?: number | null;
  working: string[];
  typing: string[];
};

export type TTeamRequest = {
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

export type TTeamPreferences = {
  email: boolean;
  push: boolean;
  digest: boolean;
  quiet_start: string;
  quiet_end: string;
};

export type TTeamProject = {
  id: string;
  name: string;
  identifier: string;
};

export type TTeamAlert = {
  identifier?: string;
  id: string;
  project_id: string;
  issue_id: string;
  kind: string;
  text: string;
  created_at: string;
};

export type SectionKey = "navigation" | "favorites" | "projects" | "groups" | "people";
export type SidebarOrder = {
  sections: SectionKey[];
  groups: string[];
  people: string[];
  pins: string[];
  hidden?: string[];
};
export type SidebarPatch = Partial<Omit<SidebarOrder, "pins" | "hidden">> & {
  pin?: { person: string; pinned: boolean };
  hide?: { room: string; hidden: boolean };
};

export type TTeamIndex = {
  sidebar?: SidebarOrder;
  me: string;
  admin: boolean;
  people: TTeamPerson[];
  rooms: TTeamRoom[];
  projects: TTeamProject[];
  requests: TTeamRequest[];
  preferences: TTeamPreferences;
  alerts?: TTeamAlert[];
};

export type TTeamItem = {
  id: string;
  name: string;
  identifier: string;
  project_id: string;
  state: string;
};

export type TTeamPost = {
  id: string;
  author_id: string;
  project_id: string;
  text: string;
  created_at: string;
  kind: string;
  message_count?: number;
  item: TTeamItem | null;
  room_id: string | null;
  message_id: number | null;
};

export type TTeamFeed = {
  posts: TTeamPost[];
  last_visit: string | null;
};
