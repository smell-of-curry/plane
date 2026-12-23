/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { describe, expect, it } from "vitest";
import {
  attachmentFiles,
  attachmentProblem,
  canCreateWorkItem,
  canDeleteMessage,
  containsRoomLink,
  defaultShareProjectId,
  discussionLinkPath,
  extractMentions,
  findDirectRoom,
  insertMention,
  isForbiddenError,
  isPublicProjectRoom,
  isQuietClock,
  isVideoType,
  isWorkDirect,
  lastVisibleMessageId,
  mentionQueryAtCursor,
  mentionsMe,
  mergeMessages,
  messageTextParts,
  nextReadPointer,
  parseMessageId,
  parseWorkItemRef,
  peoplePath,
  preferencesAreValid,
  presenceLabel,
  redactRemoved,
  replyCountLabel,
  resolveAttemptKey,
  reviewedShareSummary,
  roomContextLabel,
  roomDisplayName,
  shareExcerptText,
  shouldResolveDeepLink,
  shouldRetryTeamError,
  sortRooms,
  teamIndexKey,
  teamMessagesKey,
  threadReplies,
  topLevelMessages,
} from "./helpers";
import type { TeamMessage, TeamPerson, TeamRoom } from "./types";

const person = (id: string, name: string): TeamPerson => ({
  id,
  name,
  avatar: null,
  role: "",
  team: "",
  skills: "",
  focus: "",
  availability: "",
  timezone: "",
  backup: "",
  automated: false,
  owner: "",
  permissions: "",
  paused: false,
  projects: [],
});

const room = (partial: Partial<TeamRoom> & Pick<TeamRoom, "id" | "kind">): TeamRoom => ({
  name: "",
  project_id: null,
  issue_id: null,
  members: [],
  pinned: false,
  muted: false,
  unread: 0,
  updated_at: "2026-01-01T00:00:00Z",
  preview: "",
  working: [],
  typing: [],
  ...partial,
});

const message = (id: number, parent_id: number | null = null): TeamMessage => ({
  id,
  room_id: "room-1",
  author_id: "u1",
  text: `m${id}`,
  created_at: "2026-01-01T00:00:00Z",
  edited_at: null,
  deleted: false,
  parent_id,
  mentions: [],
  reactions: {},
  files: [],
  item: null,
  request: null,
});

describe("team keys and paths", () => {
  it("uses the contract index key", () => {
    expect(teamIndexKey("acme")).toBe("/api/workspaces/acme/team/index/");
  });

  it("builds people deep links", () => {
    expect(peoplePath("acme")).toBe("/acme/people/");
    expect(peoplePath("acme", "room-1", { message: "12" })).toBe("/acme/people/room-1/?message=12");
    expect(peoplePath("acme", undefined, { user: "u2" })).toBe("/acme/people/?user=u2");
    expect(peoplePath("acme", undefined, { project: "p1" })).toBe("/acme/people/?project=p1");
  });

  it("keeps message query params on the messages key", () => {
    expect(teamMessagesKey("acme", "r1", { around: 9, q: "ship" })).toBe(
      "/api/workspaces/acme/team/rooms/r1/messages/?around=9&q=ship"
    );
  });

  it("jumps to an older hit with around rather than the latest page", () => {
    expect(teamMessagesKey("acme", "r1", { around: 3 })).toBe("/api/workspaces/acme/team/rooms/r1/messages/?around=3");
    expect(teamMessagesKey("acme", "r1")).toBe("/api/workspaces/acme/team/rooms/r1/messages/");
  });
});

describe("rooms and people", () => {
  const people = [person("me", "Ada"), person("u2", "Lin")];

  it("names a direct room after the other member", () => {
    const dm = room({ id: "r1", kind: "direct", members: ["me", "u2"] });
    expect(roomDisplayName(dm, people, "me")).toBe("Lin");
    const directory = new Map(people.map((entry) => [entry.id, entry] as const));
    expect(roomDisplayName(dm, directory, "me")).toBe("Lin");
    directory.delete("u2");
    expect(roomDisplayName(dm, directory, "me")).toBe("Direct message");
  });

  it("sorts pinned rooms first", () => {
    const sorted = sortRooms([
      room({ id: "a", kind: "group", updated_at: "2026-01-02T00:00:00Z" }),
      room({ id: "b", kind: "group", pinned: true, updated_at: "2026-01-01T00:00:00Z" }),
    ]);
    expect(sorted.map((item) => item.id)).toEqual(["b", "a"]);
  });

  it("finds an existing direct room", () => {
    const rooms = [room({ id: "r1", kind: "direct", members: ["me", "u2"] })];
    expect(findDirectRoom(rooms, "me", "u2")?.id).toBe("r1");
  });
});

describe("mentions and presence", () => {
  const people = [person("u1", "Ada Lovelace"), person("u2", "Ada")];

  it("extracts the longest matching mention", () => {
    expect(extractMentions("hello @Ada Lovelace please review", people)).toEqual(["u1"]);
  });

  it("reads an in-progress mention at the cursor", () => {
    expect(mentionQueryAtCursor("hi @Ad", 6)).toEqual({ start: 3, query: "Ad" });
  });

  it("inserts a completed mention", () => {
    expect(insertMention("hi @Ad", 6, "Ada")).toEqual({ text: "hi @Ada ", cursor: 8 });
  });

  it("labels typing without including self", () => {
    expect(presenceLabel(people, ["u1", "me"], "me", "typing")).toBe("Ada Lovelace is typing");
  });
});

describe("messages", () => {
  it("merges pages oldest first without duplicates", () => {
    expect(mergeMessages([message(2), message(3)], [message(1), message(2)]).map((item) => item.id)).toEqual([1, 2, 3]);
  });

  it("splits threads from top-level messages", () => {
    const messages = [message(1), message(2, 1), message(3)];
    expect(topLevelMessages(messages).map((item) => item.id)).toEqual([1, 3]);
    expect(threadReplies(messages, 1).map((item) => item.id)).toEqual([2]);
  });

  it("keeps direct answers, thread search hits and replies outside a loaded page visible", () => {
    const messages = [message(1), message(2, 1), message(3), message(4, 3)];
    expect(topLevelMessages(messages, { direct: true })).toEqual(messages);
    expect(topLevelMessages(messages, { search: true })).toEqual(messages);
    expect(topLevelMessages(messages, { focus: 2 }).map((m) => m.id)).toEqual([1, 2, 3]);
    expect(topLevelMessages([message(71, 1)]).map((m) => m.id)).toEqual([71]);
  });

  it("redacts removed messages on pages that were loaded earlier", () => {
    const file = { id: "f1", name: "a.png", url: "/f1", type: "image/png", size: 1 };
    const messages = [{ ...message(1), files: [file], mentions: ["me"], reactions: { "👍": ["me"] } }, message(2, 1)];
    const [removed, kept] = redactRemoved(messages, [1, 99]);
    expect(removed).toMatchObject({ id: 1, deleted: true, text: "", files: [], mentions: [], reactions: {} });
    expect(kept).toBe(messages[1]);
    expect(redactRemoved(messages)).toBe(messages);
  });

  it("offers deletion to the author and workspace admins only", () => {
    expect(canDeleteMessage(message(1), { me: "u1", admin: false })).toBe(true);
    expect(canDeleteMessage(message(1), { me: "u2", admin: false })).toBe(false);
    expect(canDeleteMessage(message(1), { me: "u2", admin: true })).toBe(true);
    expect(canDeleteMessage({ ...message(1), deleted: true }, { me: "u1", admin: true })).toBe(false);
  });

  it("returns the latest visible id for read receipts", () => {
    expect(lastVisibleMessageId([message(4), message(9), message(7)])).toBe(9);
  });
});

describe("sharing and preferences", () => {
  it("keeps a reviewed excerpt free of room links", () => {
    const excerpt = shareExcerptText("  Ship the login fix.  ");
    expect(excerpt).toBe("Ship the login fix.");
    expect(containsRoomLink(excerpt, "acme", "room-1")).toBe(false);
    expect(containsRoomLink("see /acme/people/room-1/", "acme", "room-1")).toBe(true);
  });

  it("binds related discussion links to the people message URL", () => {
    expect(discussionLinkPath("acme", { room_id: "room-9", message_id: 44, text: "Need a decision" })).toBe(
      "/acme/people/room-9/?message=44"
    );
  });
});

describe("access, navigation, and read state", () => {
  it("treats membership failures as forbidden and does not retry them", () => {
    expect(isForbiddenError({ status: 403, detail: "Team membership required." })).toBe(true);
    expect(shouldRetryTeamError({ status: 403, detail: "Team membership required." })).toBe(false);
    expect(shouldRetryTeamError({ status: 404, detail: "Not found." })).toBe(false);
    expect(shouldRetryTeamError({ status: 500, detail: "Unavailable." })).toBe(true);
  });

  it("does not retry a failed people deep link", () => {
    const key = resolveAttemptKey("u2", undefined);
    expect(shouldResolveDeepLink(undefined, "u2", undefined, null)).toBe(true);
    expect(shouldResolveDeepLink(undefined, "u2", undefined, key)).toBe(false);
    expect(shouldResolveDeepLink("room-1", "u2", undefined, null)).toBe(false);
  });

  it("advances the read pointer only through viewed messages", () => {
    expect(nextReadPointer(10, [8, 12, 11])).toBe(12);
    expect(nextReadPointer(12, [4, 9])).toBe(12);
    expect(parseMessageId("51")).toBe(51);
    expect(parseMessageId("nope")).toBeNull();
  });
});

describe("room context", () => {
  const projects = [{ id: "p1", name: "Core", identifier: "CORE" }];

  it("separates work DMs from personal DMs", () => {
    expect(isWorkDirect(room({ id: "d1", kind: "direct", members: ["me", "u2"] }))).toBe(false);
    expect(roomContextLabel(room({ id: "d1", kind: "direct", members: ["me", "u2"] }), projects)).toBe(
      "Direct message"
    );
    expect(
      roomContextLabel(
        room({ id: "d2", kind: "direct", members: ["me", "bot"], project_id: "p1", purpose: "work" }),
        projects
      )
    ).toBe("Work message · CORE");
  });

  it("flags group mentions of the current member", () => {
    expect(mentionsMe({ ...message(3), mentions: ["me"] }, "me")).toBe(true);
    expect(mentionsMe({ ...message(3), mentions: ["u2"] }, "me")).toBe(false);
    expect(mentionsMe({ ...message(3), deleted: true, mentions: ["me"] }, "me")).toBe(false);
  });
});

describe("preferences", () => {
  it("accepts empty or HH:MM quiet hours", () => {
    expect(isQuietClock("")).toBe(true);
    expect(isQuietClock("09:30")).toBe(true);
    expect(isQuietClock("9:30")).toBe(false);
    expect(
      preferencesAreValid({ email: true, push: false, digest: true, quiet_start: "22:00", quiet_end: "07:00" })
    ).toBe(true);
  });
});

describe("work items, media, and reviewed sharing", () => {
  it("parses public identifiers, browse URLs, and UUIDs", () => {
    expect(parseWorkItemRef("ADDON-27")).toBe("ADDON-27");
    expect(parseWorkItemRef("addon-27")).toBe("ADDON-27");
    expect(parseWorkItemRef("https://plane.example/acme/browse/ADDON-27/")).toBe("ADDON-27");
    expect(parseWorkItemRef("/acme/browse/addon-27")).toBe("ADDON-27");
    expect(parseWorkItemRef("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee")).toBe("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
    expect(
      parseWorkItemRef("https://plane.example/acme/projects/p1/issues/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/")
    ).toBe("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
    expect(parseWorkItemRef("not-an-item")).toBeNull();
    expect(parseWorkItemRef("")).toBeNull();
  });

  it("turns identifiers into browse parts beside mentions without fetching titles", () => {
    expect(messageTextParts("Ask @Ada about ADDON-27 today", ["Ada"])).toEqual([
      { kind: "text", value: "Ask " },
      { kind: "mention", value: "@Ada" },
      { kind: "text", value: " about " },
      { kind: "item", value: "ADDON-27", identifier: "ADDON-27" },
      { kind: "text", value: " today" },
    ]);
  });

  it("detects playable video types and labels replies grammatically", () => {
    expect(isVideoType("video/mp4")).toBe(true);
    expect(isVideoType("video/webm")).toBe(true);
    expect(isVideoType("video/quicktime")).toBe(true);
    expect(isVideoType("", "clip.mov")).toBe(true);
    expect(isVideoType("application/pdf", "notes.pdf")).toBe(false);
    expect(replyCountLabel(1)).toBe("1 reply");
    expect(replyCountLabel(2)).toBe("2 replies");
  });

  it("allows work item creation on received public project chat and keeps share summaries reviewed", () => {
    expect(isPublicProjectRoom(room({ id: "p", kind: "project" }))).toBe(true);
    expect(canCreateWorkItem(room({ id: "p", kind: "project" }), false)).toBe(true);
    expect(canCreateWorkItem(room({ id: "d", kind: "direct" }), false)).toBe(false);
    expect(canCreateWorkItem(room({ id: "d", kind: "direct" }), true)).toBe(true);
    expect(defaultShareProjectId([{ id: "p1", name: "Core", identifier: "CORE" }], "p1")).toBe("p1");
    expect(reviewedShareSummary("  Ship login.  ", "acme", "room-1")).toBe("Ship login.");
    expect(reviewedShareSummary("see /acme/people/room-1/", "acme", "room-1")).toBe("");
  });
});


describe("chat attachments", () => {
  const image = { name: "image.png", size: 4 } as File;
  const item = { kind: "file", getAsFile: () => image };

  it("copies files immediately, without duplicating clipboard items", () => {
    const files = [image];
    const captured = attachmentFiles({ files, items: [item] } as unknown as DataTransfer);
    files.length = 0;
    expect(captured).toEqual([image]);
    expect(attachmentFiles({ files, items: [item] } as unknown as DataTransfer)).toEqual([image]);
  });

  it("leaves plain text alone and ignores non-file clipboard entries", () => {
    expect(attachmentFiles({ files: [], items: [{ kind: "string" }] } as unknown as DataTransfer)).toEqual([]);
  });

  it("checks the whole draft against the server limits", () => {
    expect(attachmentProblem(Array(8).fill(image), 32)).toBeNull();
    expect(attachmentProblem(Array(9).fill(image), 100)).toBe("count");
    expect(attachmentProblem([image, image], 7)).toBe("size");
    expect(attachmentProblem([{ size: 0 } as File], 50)).toBe("empty");
  });
});
