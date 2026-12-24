/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

export type TeamRoomKind = "direct" | "group" | "project" | "issue";

export type TeamRequestKind = "question" | "asset" | "review" | string;

export type TeamTask = import("../team-nav/types").AgentTask & {
  state_group?: string | null;
  start_date?: string | null;
  target_date?: string | null;
};

export type TeamWait = {
  id: string;
  kind: string;
  on: string[];
  since: string;
  summary: string;
  identifier: string | null;
  name: string;
  project: string;
  qa: boolean;
  room_id: string | null;
  message_id: number | null;
  target: { identifier: string; name: string } | null;
};

export type TeamCheck = {
  identifier: string;
  name: string;
  project: string;
  claimed: number;
  requested: number;
  on_hold: boolean;
  updated_at: string;
};

export type TeamPerson = {
  runs?: import("../team-nav/types").AgentRun[];
  work?: TeamTask[];
  waiting?: TeamWait[];
  checks?: TeamCheck[];
  last_activity?: { at: string; identifier: string | null } | null;
  idle?: string | null;
  agent_role?: string;
  qa?: import("../team-nav/types").AgentActivity[];
  questions?: import("../team-nav/types").AgentActivity[];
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

export type TeamRoom = {
  id: string;
  name: string;
  kind: TeamRoomKind;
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
  last_message_id?: number | null;
  working: string[];
  typing: string[];
  purpose?: string;
};

export type TeamProject = {
  id: string;
  name: string;
  identifier: string;
};

export type TeamRequest = {
  id: string;
  room_id: string;
  message_id: number;
  author_id: string;
  recipient_id: string;
  text: string;
  created_at: string;
  kind: TeamRequestKind;
  issue_id: string | null;
};

export type TeamPreferences = {
  email: boolean;
  push: boolean;
  digest: boolean;
  quiet_start: string;
  quiet_end: string;
};

export type TeamItem = {
  id: string;
  name: string;
  identifier: string;
  project_id: string;
  state: string;
};

export type TeamFile = {
  id: string;
  name: string;
  url: string;
  type: string;
  size: number;
};

export type TeamMessage = {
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
  files: TeamFile[];
  item: TeamItem | null;
  request: TeamRequest | null;
};

export type TeamPost = {
  id: string;
  author_id: string;
  project_id: string;
  text: string;
  created_at: string;
  kind: string;
  item: TeamItem | null;
  room_id: string | null;
  message_id: number | null;
};

export type TeamAlert = {
  id: string;
  project_id: string;
  issue_id: string;
  kind: string;
  text: string;
  created_at: string;
};

export type TeamIndex = {
  sidebar?: import("../team-nav/types").SidebarOrder;
  me: string;
  admin: boolean;
  people: TeamPerson[];
  rooms: TeamRoom[];
  projects: TeamProject[];
  requests: TeamRequest[];
  preferences: TeamPreferences;
  alerts?: TeamAlert[];
};

export type TeamProfile = {
  person: TeamPerson;
  work: TeamItem[];
  activity: TeamPost[];
};

export type TeamDiscussionLink = {
  room_id: string;
  message_id: number;
  text: string;
};

export type TeamMessagesPage = {
  messages: TeamMessage[];
  more: boolean;
  room: TeamRoom;
  links?: TeamDiscussionLink[];
};

export type TeamFeed = {
  posts: TeamPost[];
  last_visit: string | null;
};

export type TeamProfileFields = {
  role: string;
  team: string;
  skills: string;
  focus: string;
  availability: string;
  timezone: string;
  backup: string;
  devices: string[];
};

export type TeamCreateRoomPayload = {
  kind: TeamRoomKind;
  members?: string[];
  name?: string;
  project_id?: string;
  issue_id?: string;
};

export type TeamUpdateRoomPayload = {
  pinned?: boolean;
  muted?: boolean;
  name?: string;
  members?: string[];
  typing?: true;
  read?: number;
};

export type TeamSendMessagePayload = {
  text: string;
  client_id: string;
  parent_id?: number;
  mentions?: string[];
  files?: File[];
  request?: "question" | "asset" | "review" | "decision";
  recipient_id?: string;
  issue_id?: string;
};

export type TeamMessageAction =
  | { text: string }
  | { reaction: string }
  | { delete: true }
  | { issue_id: string }
  | { resolve: true; answer: string }
  | { title: string; project_id: string; summary: string };
