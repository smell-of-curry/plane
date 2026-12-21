/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { v4 as uuidv4 } from "uuid";
import { Avatar } from "@makeplane/propel/components/avatar";
import { Badge } from "@makeplane/propel/components/badge";
import { Button } from "@makeplane/propel/components/button";
import { Icon } from "@makeplane/propel/components/icon";
import { IconButton } from "@makeplane/propel/components/icon-button";
import { Input, InputGroup } from "@makeplane/propel/components/input";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "@makeplane/propel/components/menu";
import {
  AttachOutline,
  ChevronLeftOutline,
  CloseOutline,
  DeleteOutline,
  EditOutline,
  LinkOutline,
  MoreHorizontalOutline,
  PinOutline,
  SearchOutline,
  ShareAltOutline,
  TopArrowOutline,
  UnpinOutline,
} from "@makeplane/propel/icons";
import { EmojiReactionButton, EmojiReactionGroup, EmojiReactionPicker } from "@plane/blocks/emoji-reaction";
import type { EmojiReactionType } from "@plane/blocks/emoji-reaction";
import { stringToEmoji } from "@plane/blocks/emoji-icon-picker";
import { setToast } from "@plane/blocks/toast";
import { calculateTimeAgo, cn, convertBytesToSize, getFileURL } from "@plane/utils";
import { teamClient } from "./client";
import { TeamShareDialog } from "./dialogs";
import {
  canCreateWorkItem,
  discussionLinkPath,
  errorDetail,
  extractMentions,
  filterPeople,
  insertMention,
  isForbiddenError,
  isImageType,
  isVideoType,
  itemPath,
  mentionQueryAtCursor,
  mentionsMe,
  mergeMessages,
  messageTextParts,
  nextReadPointer,
  parseWorkItemRef,
  personById,
  personName,
  presenceLabel,
  replyCountLabel,
  roomContextLabel,
  roomDisplayName,
  threadReplies,
  topLevelMessages,
} from "./helpers";
import { refreshTeamIndex, refreshTeamRoom, useTeamMessages, useTeamRefresh } from "./hooks";
import type { TeamDiscussionLink, TeamIndex, TeamMessage, TeamRoom } from "./types";

const selectedExcerpt = () => window.getSelection()?.toString().trim() ?? "";

type ConversationProps = {
  workspaceSlug: string;
  index: TeamIndex;
  roomId: string;
  highlightMessageId?: number | null;
  compact?: boolean;
  onBack?: () => void;
  onOpenProfile?: (userId: string) => void;
  onRoomChange?: (room: TeamRoom) => void;
  onManageGroup?: () => void;
  onJumpToMessage?: (messageId: number) => void;
  onJumpToLatest?: () => void;
};

const QUICK_REACTIONS = ["👍", "❤️", "🎉"];

const displayReaction = (reaction: string) => {
  if (/^\d+(-\d+)*$/.test(reaction)) return stringToEmoji(reaction) || reaction;
  return reaction;
};

export function TeamConversation(props: ConversationProps) {
  const {
    workspaceSlug,
    index,
    roomId,
    highlightMessageId,
    compact = false,
    onBack,
    onOpenProfile,
    onRoomChange,
    onManageGroup,
    onJumpToMessage,
    onJumpToLatest,
  } = props;
  const [search, setSearch] = useState("");
  const [appliedSearch, setAppliedSearch] = useState("");
  const [older, setOlder] = useState<TeamMessage[]>([]);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [threadId, setThreadId] = useState<number | null>(null);
  const [share, setShare] = useState<{ messageId: number; excerpt: string } | null>(null);
  const [focusMessageId, setFocusMessageId] = useState<number | null>(highlightMessageId ?? null);
  const [searchOpen, setSearchOpen] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const viewedMaxRef = useRef(0);
  const stickToBottomRef = useRef(!highlightMessageId);
  const around = !appliedSearch && focusMessageId ? focusMessageId : undefined;
  const { data, error, isLoading, mutate } = useTeamMessages(workspaceSlug, roomId, {
    q: appliedSearch || undefined,
    around,
  });
  useTeamRefresh(workspaceSlug, roomId);

  const room = data?.room?.id === roomId ? data.room : undefined;
  const messages = useMemo(() => mergeMessages(older, data?.messages ?? []), [older, data?.messages]);
  const roots = useMemo(() => topLevelMessages(messages), [messages]);
  const threadParent = threadId != null ? messages.find((message) => message.id === threadId) : undefined;
  const replies = threadId != null ? threadReplies(messages, threadId) : [];
  const links = room?.kind === "issue" ? (data?.links ?? []) : [];
  const viewingHistory = Boolean(around);

  useEffect(() => {
    setOlder([]);
    setThreadId(null);
    setAppliedSearch("");
    setSearch("");
    setSearchOpen(false);
    setFocusMessageId(highlightMessageId ?? null);
    viewedMaxRef.current = 0;
    stickToBottomRef.current = !highlightMessageId;
  }, [highlightMessageId, roomId]);

  useEffect(() => {
    if (room) onRoomChange?.(room);
  }, [room, onRoomChange]);

  const markRead = useCallback(
    async (readId?: number) => {
      if (!room || document.visibilityState !== "visible") return;
      const lastId = readId ?? viewedMaxRef.current;
      if (!lastId) return;
      try {
        const next = await teamClient.updateRoom(workspaceSlug, room.id, { read: lastId });
        onRoomChange?.(next);
        void refreshTeamIndex(workspaceSlug);
      } catch {
        // Read receipts are best-effort while the conversation is visible.
      }
    },
    [onRoomChange, room, workspaceSlug]
  );

  useEffect(() => {
    const root = listRef.current;
    if (!root || !room) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const viewed: number[] = [];
        entries.forEach((entry) => {
          if (!entry.isIntersecting) return;
          const id = Number((entry.target as HTMLElement).dataset.messageId);
          if (Number.isInteger(id) && id > 0) viewed.push(id);
        });
        const next = nextReadPointer(viewedMaxRef.current, viewed);
        if (next > viewedMaxRef.current) {
          viewedMaxRef.current = next;
          void markRead(next);
        }
      },
      { root, threshold: 0.35 }
    );
    root.querySelectorAll("[data-message-id]").forEach((node) => observer.observe(node));
    return () => observer.disconnect();
  }, [markRead, messages, room, threadId]);

  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible") void markRead();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [markRead]);

  useEffect(() => {
    if (!focusMessageId) return;
    const node = document.getElementById(`team-message-${focusMessageId}`);
    node?.scrollIntoView({ block: "center" });
  }, [focusMessageId, messages.length]);

  useEffect(() => {
    if (focusMessageId || appliedSearch || !stickToBottomRef.current) return;
    const root = listRef.current;
    if (!root) return;
    root.scrollTop = root.scrollHeight;
  }, [appliedSearch, focusMessageId, messages.length, roomId]);

  const jumpToMessage = (messageId: number) => {
    setAppliedSearch("");
    setSearch("");
    setOlder([]);
    setFocusMessageId(messageId);
    stickToBottomRef.current = false;
    onJumpToMessage?.(messageId);
  };

  const jumpToLatest = () => {
    setAppliedSearch("");
    setSearch("");
    setOlder([]);
    setFocusMessageId(null);
    stickToBottomRef.current = true;
    onJumpToLatest?.();
  };

  const loadOlder = async () => {
    if (!data?.more || messages.length === 0) return;
    setLoadingOlder(true);
    stickToBottomRef.current = false;
    try {
      const page = await teamClient.messages(workspaceSlug, roomId, {
        before: messages[0].id,
        q: appliedSearch || undefined,
      });
      setOlder((current) => mergeMessages(page.messages, current));
    } catch (loadError) {
      setToast({ type: "error", title: "Could not load earlier messages", message: errorDetail(loadError) });
    } finally {
      setLoadingOlder(false);
    }
  };

  const afterWrite = async () => {
    await mutate();
    void refreshTeamRoom(workspaceSlug, roomId);
    void refreshTeamIndex(workspaceSlug);
  };

  const back = onBack && (
    <div className="shrink-0 md:hidden">
      <IconButton
        aria-label="Back to people"
        variant="ghost"
        size="md"
        icon={<Icon icon={ChevronLeftOutline} />}
        onClick={onBack}
      />
    </div>
  );

  if (error) {
    const forbidden = isForbiddenError(error);
    return (
      <div className="flex h-full items-center justify-center p-6 text-secondary" role="alert">
        {back}
        {forbidden
          ? "You do not have access to this conversation."
          : errorDetail(error, "Could not load this conversation.")}
      </div>
    );
  }

  if (isLoading || !room) {
    return <div className="flex h-full items-center justify-center text-secondary">Loading conversation…</div>;
  }

  const title = roomDisplayName(room, index.people, index.me);
  const peer = room.kind === "direct" ? room.members.find((id) => id !== index.me) : null;
  const preference = async (value: { pinned: boolean } | { muted: boolean }) => {
    try {
      const next = await teamClient.updateRoom(workspaceSlug, room.id, value);
      onRoomChange?.(next);
      await refreshTeamIndex(workspaceSlug);
    } catch (reason) {
      setToast({ type: "error", title: "Could not update conversation", message: errorDetail(reason) });
    }
  };
  const context = roomContextLabel(room, index.projects);
  const typing = presenceLabel(index.people, room.typing, index.me, "typing");
  const working = presenceLabel(index.people, room.working, index.me, "working");

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden bg-surface-1">
      <header
        className={cn(
          "flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-subtle",
          compact ? "px-3 py-2" : "px-4 py-3"
        )}
      >
        <div className="flex min-w-0 flex-1 items-center gap-1">
          {back}
          <div className="min-w-0">
            <h2 className="truncate text-h5-medium text-primary" title={title}>
              {peer && onOpenProfile ? (
                <button
                  type="button"
                  className="block max-w-full truncate text-left hover:underline"
                  aria-label={`${title} profile`}
                  onClick={() => onOpenProfile(peer)}
                >
                  {title}
                </button>
              ) : (
                title
              )}
            </h2>
            <p className="truncate text-body-xs-regular text-tertiary">
              {working || typing || `${context} · ${room.members.length} members`}
            </p>
          </div>
        </div>
        <div className="flex min-w-0 flex-wrap items-center justify-end gap-1">
          <IconButton
            aria-label="Search messages"
            variant="ghost"
            size="sm"
            icon={<Icon icon={SearchOutline} />}
            onClick={() => setSearchOpen((open) => !open)}
          />
          <IconButton
            aria-label={room.pinned ? "Unpin conversation" : "Pin conversation"}
            variant="ghost"
            size="sm"
            icon={<Icon icon={room.pinned ? UnpinOutline : PinOutline} />}
            onClick={() => void preference({ pinned: !room.pinned })}
          />
          <Button
            variant="secondary"
            size="sm"
            stretch="auto"
            label={room.muted ? "Unmute" : "Mute"}
            onClick={() => void preference({ muted: !room.muted })}
          />
          {room.kind === "group" && room.can_manage && onManageGroup && (
            <Button variant="secondary" size="sm" stretch="auto" label="Manage" onClick={onManageGroup} />
          )}
        </div>
        {searchOpen && (
          <form
            className="flex w-full min-w-0 items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              setAppliedSearch(search.trim());
              setOlder([]);
              setFocusMessageId(null);
              stickToBottomRef.current = false;
            }}
          >
            <div className="min-w-0 flex-1">
              <InputGroup size="lg">
                <SearchOutline className="text-secondary" width={14} height={14} />
                <Input
                  size="lg"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder="Search this conversation"
                  aria-label="Search messages"
                />
              </InputGroup>
            </div>
            <Button variant="secondary" size="sm" stretch="auto" type="submit" label="Search" />
            {appliedSearch && (
              <Button
                variant="ghost"
                size="sm"
                stretch="auto"
                type="button"
                label="Clear"
                onClick={() => {
                  setAppliedSearch("");
                  setSearch("");
                  setOlder([]);
                }}
              />
            )}
          </form>
        )}
      </header>

      {links.length > 0 && <RelatedDiscussions workspaceSlug={workspaceSlug} links={links} />}

      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        <div
          ref={listRef}
          className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden overflow-y-auto px-4 py-3"
          role="log"
          aria-live="polite"
          onScroll={(event) => {
            const node = event.currentTarget;
            stickToBottomRef.current = node.scrollHeight - node.scrollTop - node.clientHeight < 48;
          }}
        >
          {(data?.more || viewingHistory || appliedSearch) && (
            <div className="mb-3 flex flex-wrap justify-center gap-2">
              {data?.more && (
                <Button
                  variant="secondary"
                  size="sm"
                  stretch="auto"
                  label={loadingOlder ? "Loading" : "Load earlier"}
                  loading={loadingOlder}
                  onClick={() => void loadOlder()}
                />
              )}
              {(viewingHistory || appliedSearch) && (
                <Button variant="secondary" size="sm" stretch="auto" label="Jump to latest" onClick={jumpToLatest} />
              )}
            </div>
          )}
          {appliedSearch && (
            <p className="mb-2 text-center text-body-xs-regular text-tertiary">
              {roots.length === 0
                ? "No matching messages."
                : "Search results. Open a match to see surrounding messages."}
            </p>
          )}
          {roots.length === 0 && !appliedSearch && <p className="py-8 text-center text-secondary">No messages yet.</p>}
          {roots.map((message) => (
            <MessageCard
              key={message.id}
              workspaceSlug={workspaceSlug}
              index={index}
              room={room}
              message={message}
              highlighted={focusMessageId === message.id}
              replyCount={threadReplies(messages, message.id).length}
              searchHit={Boolean(appliedSearch)}
              onOpenProfile={onOpenProfile}
              onReply={() => setThreadId(message.id)}
              onOpenHit={() => jumpToMessage(message.id)}
              onShare={(excerpt) => setShare({ messageId: message.id, excerpt })}
              onChanged={afterWrite}
            />
          ))}
        </div>

        {threadParent && (
          <aside className="absolute inset-0 z-10 flex min-h-0 w-full flex-col border-l border-subtle bg-surface-1 md:static md:w-80 md:max-w-sm">
            <div className="flex items-center justify-between border-b border-subtle px-3 py-2">
              <h3 className="text-body-sm-medium text-primary">Thread</h3>
              <IconButton
                aria-label="Close thread"
                variant="ghost"
                size="sm"
                icon={<Icon icon={CloseOutline} />}
                onClick={() => setThreadId(null)}
              />
            </div>
            <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-3 py-2">
              <MessageCard
                workspaceSlug={workspaceSlug}
                index={index}
                room={room}
                message={threadParent}
                highlighted={focusMessageId === threadParent.id}
                replyCount={replies.length}
                onOpenProfile={onOpenProfile}
                onShare={(excerpt) => setShare({ messageId: threadParent.id, excerpt })}
                onChanged={afterWrite}
              />
              {replies.map((reply) => (
                <MessageCard
                  key={reply.id}
                  workspaceSlug={workspaceSlug}
                  index={index}
                  room={room}
                  message={reply}
                  highlighted={focusMessageId === reply.id}
                  replyCount={0}
                  onOpenProfile={onOpenProfile}
                  onShare={(excerpt) => setShare({ messageId: reply.id, excerpt })}
                  onChanged={afterWrite}
                />
              ))}
            </div>
            <Composer
              key={`thread-${room.id}-${threadParent.id}`}
              workspaceSlug={workspaceSlug}
              index={index}
              room={room}
              parentId={threadParent.id}
              assetReply={threadParent.request?.kind === "asset" && threadParent.request.recipient_id === index.me}
              onSent={afterWrite}
            />
          </aside>
        )}
      </div>

      {!threadParent && (
        <Composer key={`room-${room.id}`} workspaceSlug={workspaceSlug} index={index} room={room} onSent={afterWrite} />
      )}

      {share && (
        <TeamShareDialog
          open
          workspaceSlug={workspaceSlug}
          roomId={room.id}
          messageId={share.messageId}
          excerpt={share.excerpt}
          projects={index.projects}
          defaultProjectId={room.project_id}
          onClose={() => setShare(null)}
          onShared={() => void afterWrite()}
        />
      )}
    </div>
  );
}

function RelatedDiscussions(props: { workspaceSlug: string; links: TeamDiscussionLink[] }) {
  const { workspaceSlug, links } = props;
  return (
    <section className="shrink-0 border-b border-subtle px-4 py-2" aria-label="Related discussions">
      <h3 className="mb-1 text-caption-md-medium text-tertiary">Related discussions</h3>
      <ul className="flex max-h-28 flex-col gap-1 overflow-y-auto">
        {links.map((link) => {
          const href = discussionLinkPath(workspaceSlug, link);
          return (
            <li key={`${link.room_id}-${link.message_id}`}>
              <Link href={href} className="block truncate text-body-xs-medium text-accent-primary">
                {link.text || "Open discussion"}
              </Link>
              <p className="truncate text-caption-md-regular text-tertiary">{href}</p>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

type MessageCardProps = {
  workspaceSlug: string;
  index: TeamIndex;
  room: TeamRoom;
  message: TeamMessage;
  highlighted: boolean;
  replyCount: number;
  searchHit?: boolean;
  onOpenProfile?: (userId: string) => void;
  onReply?: () => void;
  onOpenHit?: () => void;
  onShare: (excerpt: string) => void;
  onChanged: () => Promise<void> | void;
};

function MessageCard(props: MessageCardProps) {
  const {
    workspaceSlug,
    index,
    room,
    message,
    highlighted,
    replyCount,
    searchHit,
    onOpenProfile,
    onReply,
    onOpenHit,
    onShare,
    onChanged,
  } = props;
  const author = personById(index.people, message.author_id);
  const mine = message.author_id === index.me;
  const mentioned = mentionsMe(message, index.me);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(message.text);
  const [answer, setAnswer] = useState("");
  const [pickerOpen, setPickerOpen] = useState(false);
  const [linking, setLinking] = useState(false);

  const reactions: EmojiReactionType[] = Object.entries(message.reactions ?? {})
    .filter(([, users]) => users.length > 0)
    .map(([reaction, users]) => ({
      emoji: displayReaction(reaction),
      count: users.length,
      reacted: users.includes(index.me),
      users: users.map((id) => personName(index.people, id)),
    }));

  const react = async (reaction: string) => {
    try {
      await teamClient.actOnMessage(workspaceSlug, message.id, { reaction });
      await onChanged();
    } catch (error) {
      setToast({ type: "error", title: "Could not react", message: errorDetail(error) });
    }
  };

  const saveEdit = async () => {
    try {
      await teamClient.actOnMessage(workspaceSlug, message.id, { text: draft });
      setEditing(false);
      await onChanged();
    } catch (error) {
      setToast({ type: "error", title: "Could not edit", message: errorDetail(error) });
    }
  };

  const remove = async () => {
    try {
      await teamClient.actOnMessage(workspaceSlug, message.id, { delete: true });
      await onChanged();
    } catch (error) {
      setToast({ type: "error", title: "Could not delete", message: errorDetail(error) });
    }
  };

  const resolve = async () => {
    if (!answer.trim()) return;
    try {
      await teamClient.actOnMessage(workspaceSlug, message.id, { resolve: true, answer: answer.trim() });
      setAnswer("");
      await onChanged();
    } catch (error) {
      setToast({ type: "error", title: "Could not answer", message: errorDetail(error) });
    }
  };

  const linkItem = async (issueId: string) => {
    try {
      await teamClient.actOnMessage(workspaceSlug, message.id, { issue_id: issueId });
      await onChanged();
      return true;
    } catch (error) {
      setToast({ type: "error", title: "Could not link item", message: errorDetail(error) });
      return false;
    }
  };

  const assetRequest = message.request?.kind === "asset";
  const canAnswerRequest = Boolean(message.request && message.request.recipient_id === index.me && !assetRequest);
  const showCreateItem = Boolean(index.projects[0] && canCreateWorkItem(room, mine));

  return (
    <article
      id={`team-message-${message.id}`}
      data-message-id={message.id}
      className={cn(
        "group mb-1.5 rounded-md px-2 py-1.5",
        highlighted && "bg-layer-1",
        mentioned && "border border-subtle bg-layer-1"
      )}
    >
      <div className="flex min-w-0 items-start gap-2">
        <button type="button" className="shrink-0" onClick={() => onOpenProfile?.(message.author_id)}>
          <Avatar
            alt={author?.name ?? "Member"}
            fallback={(author?.name ?? "?").slice(0, 1).toUpperCase()}
            size="sm"
            src={getFileURL(author?.avatar ?? "")}
          />
        </button>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 flex-wrap items-baseline gap-2">
            <button
              type="button"
              className="truncate text-body-sm-medium text-primary"
              onClick={() => onOpenProfile?.(message.author_id)}
            >
              {author?.name ?? "Member"}
            </button>
            <time className="text-caption-md-regular text-tertiary" dateTime={message.created_at}>
              {calculateTimeAgo(message.created_at)}
              {message.edited_at ? " · edited" : ""}
            </time>
            {mentioned && room.kind !== "direct" && <Badge variant="brand" size="xs" label="Mentioned you" />}
          </div>
          {message.deleted ? (
            <p className="text-body-sm-regular text-tertiary italic">Message deleted</p>
          ) : editing ? (
            <div className="mt-1 flex flex-col gap-2">
              <textarea
                className="min-h-16 w-full rounded-md border border-subtle bg-layer-1 px-2 py-1 text-primary"
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                aria-label="Edit message"
              />
              <div className="flex gap-2">
                <Button variant="primary" size="sm" stretch="auto" label="Save" onClick={() => void saveEdit()} />
                <Button variant="secondary" size="sm" stretch="auto" label="Cancel" onClick={() => setEditing(false)} />
              </div>
            </div>
          ) : (
            <p className="text-body-sm-regular break-words whitespace-pre-wrap text-primary">
              <MentionText
                workspaceSlug={workspaceSlug}
                text={message.text}
                people={index.people}
                mentions={message.mentions}
              />
            </p>
          )}

          {searchHit && onOpenHit && (
            <Button variant="ghost" size="sm" stretch="auto" label="Jump to message" onClick={onOpenHit} />
          )}

          {message.files?.length > 0 && (
            <ul className="mt-2 flex flex-col gap-2">
              {message.files.map((file) => {
                const href = getFileURL(file.url);
                const download = (
                  <a href={href} download={file.name} className="text-body-xs-medium break-all text-accent-primary">
                    {file.name} · {convertBytesToSize(file.size)}
                  </a>
                );
                return (
                  <li key={file.id} className="flex min-w-0 flex-col gap-1">
                    {isImageType(file.type) && href ? (
                      <a href={href} target="_blank" rel="noreferrer">
                        <img
                          src={href}
                          alt={file.name}
                          className="max-h-48 max-w-full rounded-md border border-subtle"
                        />
                      </a>
                    ) : null}
                    {isVideoType(file.type, file.name) && href ? (
                      <video
                        className="max-h-56 max-w-full rounded-md border border-subtle bg-layer-1"
                        controls
                        playsInline
                        preload="metadata"
                        src={href}
                      >
                        {file.name}
                      </video>
                    ) : null}
                    {download}
                  </li>
                );
              })}
            </ul>
          )}

          {message.item && (
            <Link
              href={itemPath(workspaceSlug, message.item.identifier)}
              className="mt-2 inline-flex max-w-full items-center gap-1 truncate rounded-md border border-subtle px-2 py-1 text-body-xs-medium text-primary"
            >
              <LinkOutline className="size-3.5 shrink-0" />
              <span className="truncate">
                {message.item.identifier} {message.item.name}
              </span>
            </Link>
          )}

          {message.request && (
            <div className="mt-2 rounded-md border border-subtle bg-layer-1 p-2">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="neutral" size="sm" label={message.request.kind} />
                <span className="text-body-xs-regular text-secondary">
                  For {personName(index.people, message.request.recipient_id)}
                </span>
              </div>
              {assetRequest && message.request.recipient_id === index.me && (
                <div className="mt-2 flex flex-col gap-2">
                  <p className="text-body-xs-regular text-secondary">
                    Reply in thread and attach the file. Typing an answer does not complete an asset request.
                  </p>
                  {onReply && (
                    <Button variant="secondary" size="sm" stretch="auto" label="Reply in thread" onClick={onReply} />
                  )}
                </div>
              )}
              {canAnswerRequest && (
                <div className="mt-2 flex flex-col gap-2">
                  <textarea
                    className="min-h-14 w-full rounded-md border border-subtle bg-surface-1 px-2 py-1 text-primary"
                    value={answer}
                    onChange={(event) => setAnswer(event.target.value)}
                    placeholder="Write an answer"
                    aria-label="Answer request"
                  />
                  <Button
                    variant="primary"
                    size="sm"
                    stretch="auto"
                    label="Send answer"
                    disabled={!answer.trim()}
                    onClick={() => void resolve()}
                  />
                </div>
              )}
            </div>
          )}

          {reactions.length > 0 && (
            <div className="mt-2">
              <EmojiReactionGroup
                reactions={reactions}
                onReactionClick={(emoji) => void react(emoji)}
                showAddButton
                addReactionButton={
                  <EmojiReactionPicker
                    isOpen={pickerOpen}
                    handleToggle={setPickerOpen}
                    onChange={(emoji) => void react(emoji)}
                    render={<EmojiReactionButton />}
                    placement="bottom-start"
                  />
                }
              />
            </div>
          )}

          <div className="mt-1 flex flex-wrap items-center gap-1">
            {onReply && replyCount > 0 && (
              <Button variant="ghost" size="sm" stretch="auto" label={replyCountLabel(replyCount)} onClick={onReply} />
            )}
            <div className="flex flex-wrap items-center gap-1 opacity-100 md:opacity-0 md:group-focus-within:opacity-100 md:group-hover:opacity-100">
              {QUICK_REACTIONS.map((emoji) => (
                <button
                  key={emoji}
                  type="button"
                  className="rounded px-1 text-body-sm-regular hover:bg-layer-1-hover"
                  aria-label={`React ${emoji}`}
                  onClick={() => void react(emoji)}
                >
                  {emoji}
                </button>
              ))}
              {onReply && replyCount === 0 && (
                <Button variant="ghost" size="sm" stretch="auto" label="Reply" onClick={onReply} />
              )}
              {!message.deleted && (
                <Button
                  variant="ghost"
                  size="sm"
                  stretch="auto"
                  label="Share"
                  onClick={() => onShare(selectedExcerpt())}
                />
              )}
              {!message.deleted && (
                <Menu>
                  <MenuTrigger
                    render={
                      <IconButton
                        aria-label="Message options"
                        variant="ghost"
                        size="xs"
                        icon={<Icon icon={MoreHorizontalOutline} />}
                      />
                    }
                  />
                  <MenuContent side="bottom" align="end">
                    {mine && (
                      <MenuItem icon={<Icon icon={EditOutline} />} label="Edit" onClick={() => setEditing(true)} />
                    )}
                    {mine && (
                      <MenuItem icon={<Icon icon={DeleteOutline} />} label="Delete" onClick={() => void remove()} />
                    )}
                    <MenuItem
                      icon={<Icon icon={ShareAltOutline} />}
                      label="Share excerpt"
                      onClick={() => onShare(selectedExcerpt())}
                    />
                    {showCreateItem && (
                      <MenuItem
                        icon={<Icon icon={LinkOutline} />}
                        label="Create work item"
                        onClick={() => onShare(selectedExcerpt())}
                      />
                    )}
                    {!message.item && (
                      <MenuItem
                        icon={<Icon icon={LinkOutline} />}
                        label="Link work item"
                        onClick={() => setLinking(true)}
                      />
                    )}
                  </MenuContent>
                </Menu>
              )}
            </div>
          </div>
          {linking && !message.item && !message.deleted && (
            <ItemLinker messageId={message.id} onLink={linkItem} onCancel={() => setLinking(false)} />
          )}
        </div>
      </div>
    </article>
  );
}

function MentionText(props: { workspaceSlug: string; text: string; people: TeamIndex["people"]; mentions: string[] }) {
  const { workspaceSlug, text, people, mentions } = props;
  const names = mentions.map((id) => personById(people, id)?.name).filter((name): name is string => Boolean(name));
  return (
    <>
      {messageTextParts(text, names).map((part, index) => {
        if (part.kind === "mention") {
          return (
            <span key={`${part.kind}-${index}`} className="rounded bg-layer-1 px-0.5 text-accent-primary">
              {part.value}
            </span>
          );
        }
        if (part.kind === "item") {
          return (
            <Link
              key={`${part.kind}-${index}`}
              href={itemPath(workspaceSlug, part.identifier)}
              className="text-accent-primary underline"
            >
              {part.value}
            </Link>
          );
        }
        return <span key={`${part.kind}-${index}`}>{part.value}</span>;
      })}
    </>
  );
}

function ItemLinker(props: { messageId: number; onLink: (issueId: string) => Promise<boolean>; onCancel: () => void }) {
  const { messageId, onLink, onCancel } = props;
  const [issueId, setIssueId] = useState("");
  const [linking, setLinking] = useState(false);
  return (
    <form
      className="mt-1 flex min-w-0 flex-wrap items-center gap-1"
      onSubmit={(event) => {
        event.preventDefault();
        const ref = parseWorkItemRef(issueId);
        if (!ref) {
          setToast({
            type: "error",
            title: "Could not link item",
            message: "Enter PROJECT-123, a work item URL, or an id.",
          });
          return;
        }
        setLinking(true);
        void onLink(ref).then((ok) => {
          setLinking(false);
          if (ok) onCancel();
        });
      }}
    >
      <Input
        size="lg"
        id={`link-item-${messageId}`}
        value={issueId}
        onChange={(event) => setIssueId(event.target.value)}
        placeholder="PROJECT-123, URL, or id"
        aria-label="Link work item"
      />
      <Button
        variant="secondary"
        size="sm"
        stretch="auto"
        type="submit"
        label="Link"
        disabled={!issueId.trim() || linking}
      />
      <Button variant="ghost" size="sm" stretch="auto" type="button" label="Cancel" onClick={onCancel} />
    </form>
  );
}

function UploadPreview({ file }: { file: File }) {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    const preview = URL.createObjectURL(file);
    setUrl(preview);
    return () => URL.revokeObjectURL(preview);
  }, [file]);
  return url ? <img src={url} alt="" className="size-8 rounded object-cover" /> : null;
}

type ComposerRequest = "question" | "asset" | "review" | "decision";

type ComposerProps = {
  workspaceSlug: string;
  index: TeamIndex;
  room: TeamRoom;
  parentId?: number;
  assetReply?: boolean;
  onSent: () => Promise<void> | void;
};

function Composer(props: ComposerProps) {
  const { workspaceSlug, index, room, parentId, assetReply = false, onSent } = props;
  const [text, setText] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [request, setRequest] = useState<ComposerRequest | "">("");
  const [recipientId, setRecipientId] = useState("");
  const [sending, setSending] = useState(false);
  const [cursor, setCursor] = useState(0);
  const [composing, setComposing] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const typingTimer = useRef<number | null>(null);
  const mention = mentionQueryAtCursor(text, cursor);
  const mentionPeople = mention
    ? filterPeople(
        index.people.filter(
          (person) => room.members.includes(person.id) || room.kind === "project" || room.kind === "issue"
        ),
        mention.query,
        index.me
      ).slice(0, 6)
    : [];

  useEffect(() => {
    return () => {
      if (typingTimer.current) window.clearTimeout(typingTimer.current);
    };
  }, []);

  const pingTyping = () => {
    if (typingTimer.current) window.clearTimeout(typingTimer.current);
    typingTimer.current = window.setTimeout(() => {
      void teamClient.updateRoom(workspaceSlug, room.id, { typing: true }).catch(() => undefined);
    }, 400);
  };

  const send = async () => {
    const body = text.trim();
    if ((!body && files.length === 0) || sending) return;
    if (request && !recipientId) {
      setToast({ type: "error", title: "Pick a recipient", message: "Requests need someone to answer." });
      return;
    }
    if (typingTimer.current) window.clearTimeout(typingTimer.current);
    setSending(true);
    try {
      await teamClient.sendMessage(workspaceSlug, room.id, {
        text: body,
        client_id: uuidv4(),
        parent_id: parentId,
        mentions: extractMentions(body, index.people),
        files,
        request: request || undefined,
        recipient_id: request ? recipientId : undefined,
        issue_id: room.issue_id ?? undefined,
      });
      setText("");
      setFiles([]);
      setRequest("");
      setRecipientId("");
      await onSent();
    } catch (error) {
      setToast({ type: "error", title: "Could not send", message: errorDetail(error) });
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="shrink-0 border-t border-subtle p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
      {assetReply && (
        <p className="mb-2 text-body-xs-regular text-secondary">Attach the requested file with this thread reply.</p>
      )}
      {mentionPeople.length > 0 && (
        <ul className="mb-2 max-h-36 overflow-y-auto rounded-md border border-subtle bg-layer-1" role="listbox">
          {mentionPeople.map((person) => (
            <li key={person.id}>
              <button
                type="button"
                className="flex w-full px-3 py-2 text-left text-body-sm-regular hover:bg-layer-1-hover"
                onClick={() => {
                  const next = insertMention(text, cursor, person.name);
                  setText(next.text);
                  setCursor(next.cursor);
                }}
              >
                {person.name}
              </button>
            </li>
          ))}
        </ul>
      )}
      {files.length > 0 && (
        <ul className="mb-2 flex flex-wrap gap-2">
          {files.map((file) => (
            <li
              key={`${file.name}-${file.size}`}
              className="flex max-w-full items-center gap-1 rounded-md bg-layer-1 px-2 py-1"
            >
              {isImageType(file.type) ? <UploadPreview file={file} /> : null}
              <span className="max-w-32 truncate text-body-xs-regular">{file.name}</span>
              <button
                type="button"
                aria-label={`Remove ${file.name}`}
                onClick={() => setFiles((current) => current.filter((item) => item !== file))}
              >
                <CloseOutline className="size-3.5" />
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="mb-2 flex flex-wrap gap-2">
        <select
          className="max-w-full rounded-md border border-subtle bg-layer-1 px-2 py-1 text-body-xs-regular text-primary"
          value={request}
          aria-label="Request type"
          onChange={(event) => setRequest(event.target.value as typeof request)}
        >
          <option value="">Message</option>
          <option value="question">Question</option>
          <option value="asset">Asset</option>
          <option value="review">Review</option>
          <option value="decision">Decision</option>
        </select>
        {request && (
          <select
            className="max-w-full rounded-md border border-subtle bg-layer-1 px-2 py-1 text-body-xs-regular text-primary"
            value={recipientId}
            aria-label="Request recipient"
            onChange={(event) => setRecipientId(event.target.value)}
          >
            <option value="">Recipient</option>
            {index.people
              .filter(
                (person) => person.id !== index.me && (room.members.includes(person.id) || room.kind !== "direct")
              )
              .map((person) => (
                <option key={person.id} value={person.id}>
                  {person.name}
                </option>
              ))}
          </select>
        )}
      </div>
      <div className="flex min-w-0 items-end gap-2">
        <input
          ref={fileRef}
          type="file"
          multiple
          className="hidden"
          onChange={(event) => {
            setFiles((current) => [...current, ...Array.from(event.target.files ?? [])]);
            event.target.value = "";
          }}
        />
        <IconButton
          aria-label="Attach files"
          variant="ghost"
          size="sm"
          icon={<Icon icon={AttachOutline} />}
          onClick={() => fileRef.current?.click()}
        />
        <textarea
          className="max-h-32 min-h-10 min-w-0 flex-1 resize-none rounded-md border border-subtle bg-layer-1 px-3 py-2 text-primary"
          value={text}
          placeholder={
            assetReply ? "Reply in thread and attach the file" : parentId ? "Reply in thread" : "Write a message"
          }
          aria-label={
            assetReply ? "Reply in thread and attach the file" : parentId ? "Reply in thread" : "Write a message"
          }
          onChange={(event) => {
            setText(event.target.value);
            setCursor(event.target.selectionStart);
            if (event.target.value.trim()) pingTyping();
          }}
          onClick={(event) => setCursor(event.currentTarget.selectionStart)}
          onKeyUp={(event) => setCursor(event.currentTarget.selectionStart)}
          onCompositionStart={() => setComposing(true)}
          onCompositionEnd={() => setComposing(false)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !composing && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void send();
            }
          }}
        />
        <IconButton
          aria-label="Send message"
          variant="primary"
          size="sm"
          icon={<Icon icon={TopArrowOutline} />}
          disabled={sending || (!text.trim() && files.length === 0)}
          onClick={() => void send()}
        />
      </div>
    </div>
  );
}
