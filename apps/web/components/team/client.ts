/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { API_BASE_URL } from "@plane/constants";
import { APIService } from "@/services/api.service";
import type {
  TeamCreateRoomPayload,
  TeamFeed,
  TeamIndex,
  TeamMessage,
  TeamMessageAction,
  TeamMessagesPage,
  TeamPerson,
  TeamPost,
  TeamPreferences,
  TeamProfile,
  TeamProfileFields,
  TeamRoom,
  TeamSendMessagePayload,
  TeamUpdateRoomPayload,
} from "./types";

/** `removed` lists recently deleted message ids so pages loaded earlier can be redacted. */
type TeamMessagesResult = TeamMessagesPage & { removed?: number[] };

const teamPath = (workspaceSlug: string, suffix: string) => `/api/workspaces/${workspaceSlug}/team/${suffix}`;

class TeamClient extends APIService {
  constructor() {
    super(API_BASE_URL);
  }

  private unwrap<T>(promise: Promise<{ data: T }>): Promise<T> {
    return promise
      .then((response) => response.data)
      .catch((error) => {
        const data = error?.response?.data;
        if (data && typeof data === "object") {
          throw { ...data, status: error.response.status };
        }
        throw error;
      });
  }

  index(workspaceSlug: string, split = false) {
    return this.unwrap<TeamIndex>(this.get(teamPath(workspaceSlug, split ? "index/?view=core" : "index/")));
  }

  ownProfile(workspaceSlug: string) {
    return this.unwrap<TeamPerson>(this.get(teamPath(workspaceSlug, "profile/")));
  }

  profile(workspaceSlug: string, userId: string) {
    return this.unwrap<TeamProfile>(this.get(teamPath(workspaceSlug, `profile/${userId}/`)));
  }

  updateProfile(workspaceSlug: string, fields: Partial<TeamProfileFields>, userId?: string) {
    return this.unwrap<TeamPerson>(
      this.post(teamPath(workspaceSlug, userId ? `profile/${userId}/` : "profile/"), fields)
    );
  }

  updatePreferences(workspaceSlug: string, preferences: TeamPreferences) {
    return this.unwrap<TeamPreferences>(this.post(teamPath(workspaceSlug, "preferences/"), preferences));
  }

  registerDevice(workspaceSlug: string, token: string, remove?: boolean) {
    return this.unwrap<{ ok?: boolean }>(this.post(teamPath(workspaceSlug, "device/"), { token, remove }));
  }

  createRoom(workspaceSlug: string, payload: TeamCreateRoomPayload) {
    return this.unwrap<TeamRoom>(this.post(teamPath(workspaceSlug, "rooms/"), payload));
  }

  typing(workspaceSlug: string, roomId: string) {
    return this.unwrap<{ typing: string[] }>(this.get(teamPath(workspaceSlug, `rooms/${roomId}/typing/`)));
  }

  pingTyping(workspaceSlug: string, roomId: string) {
    return this.unwrap<{ ok: boolean }>(this.post(teamPath(workspaceSlug, `rooms/${roomId}/?ack=1`), { typing: true }));
  }

  updateRoom(workspaceSlug: string, roomId: string, payload: TeamUpdateRoomPayload) {
    return this.unwrap<TeamRoom>(this.post(teamPath(workspaceSlug, `rooms/${roomId}/`), payload));
  }

  messages(workspaceSlug: string, roomId: string, params?: { before?: number; q?: string; around?: number }) {
    return this.unwrap<TeamMessagesResult>(this.get(teamPath(workspaceSlug, `rooms/${roomId}/messages/`), { params }));
  }

  sendMessage(workspaceSlug: string, roomId: string, payload: TeamSendMessagePayload) {
    const files = payload.files ?? [];
    if (files.length === 0) {
      const { files: _files, ...json } = payload;
      return this.unwrap<TeamMessage>(this.post(teamPath(workspaceSlug, `rooms/${roomId}/messages/`), json));
    }
    const form = new FormData();
    form.append("text", payload.text);
    form.append("client_id", payload.client_id);
    if (payload.parent_id != null) form.append("parent_id", String(payload.parent_id));
    (payload.mentions ?? []).forEach((mention) => form.append("mentions", mention));
    files.forEach((file) => form.append("files", file));
    if (payload.request) form.append("request", payload.request);
    if (payload.recipient_id) form.append("recipient_id", payload.recipient_id);
    if (payload.issue_id) form.append("issue_id", payload.issue_id);
    return this.unwrap<TeamMessage>(
      this.post(teamPath(workspaceSlug, `rooms/${roomId}/messages/`), form, {
        headers: { "Content-Type": "multipart/form-data" },
      })
    );
  }

  actOnMessage(workspaceSlug: string, messageId: number, payload: TeamMessageAction) {
    return this.unwrap<TeamMessage>(this.post(teamPath(workspaceSlug, `messages/${messageId}/`), payload));
  }

  feed(workspaceSlug: string) {
    return this.unwrap<TeamFeed>(this.get(teamPath(workspaceSlug, "feed/")));
  }

  createFeedPost(workspaceSlug: string, text: string, projectId: string) {
    return this.unwrap<TeamPost>(this.post(teamPath(workspaceSlug, "feed/"), { text, project_id: projectId }));
  }

  markFeedSeen(workspaceSlug: string) {
    return this.unwrap<TeamFeed>(this.post(teamPath(workspaceSlug, "feed/"), { seen: true }));
  }

  updateAgent(workspaceSlug: string, userId: string, payload: { paused: boolean } | { permissions: string[] }) {
    return this.unwrap<TeamPerson>(this.post(teamPath(workspaceSlug, `agents/${userId}/`), payload));
  }
}

export const teamClient = new TeamClient();
