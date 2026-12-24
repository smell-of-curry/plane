/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { createPortal } from "react-dom";
import { observer } from "mobx-react";
import { AttachmentLink } from "@/components/issues/attachment/preview";
import { useFileSize } from "@/hooks/use-file-size";
import { useAppTheme } from "@/hooks/store/use-app-theme";
import { AppSidebarToggleButton } from "@/components/sidebar/sidebar-toggle-button";
import { TeamNotifications } from "../team-nav/notifications";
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
  ChatOutline,
  ChevronDownOutline,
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
import { ConfirmDialog } from "@plane/blocks/dialog";
import { setToast } from "@plane/blocks/toast";
import { cn, convertBytesToSize, getFileURL } from "@plane/utils";
import { teamClient } from "./client";
import { useRoomTyping } from "./use-room-typing";
import { TeamShareDialog } from "./dialogs";
import {
  attachmentFiles,
  attachmentProblem,
  canCreateWorkItem,
  canDeleteMessage,
  discussionLinkPath,
  errorDetail,
  errorStatus,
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
  redactRemoved,
  replyCountLabel,
  roomContextLabel,
  roomDisplayName,
  threadReplies,
  topLevelMessages,
} from "./helpers";
import { refreshAfterWrite, refreshTeamIndex, useTeamMessages, useTeamRefresh } from "./hooks";
import type { TeamDiscussionLink, TeamIndex, TeamMessage, TeamRoom } from "./types";

const selectedExcerpt = () => window.getSelection()?.toString().trim() ?? "";

type ConversationProps = {
  workspaceSlug: string;
  index: TeamIndex;
  roomId: string;
  highlightMessageId?: number | null;
  compact?: boolean;
  onBack?: () => void;
  actionsHost?: HTMLElement | null;
  onOpenProfile?: (userId: string) => void;
  onRoomChange?: (room: TeamRoom) => void;
  onManageGroup?: () => void;
  onJumpToMessage?: (messageId: number) => void;
  onJumpToLatest?: () => void;
};

const clockLabel = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const fullLabel = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

function messageTime(timestamp: string) {
  const instant = new Date(timestamp);
  if (Number.isNaN(instant.getTime())) return "";
  return (instant.toDateString() === new Date().toDateString() ? clockLabel : fullLabel).format(instant);
}

const RoomNavigation = observer(function RoomNavigation({ slug }: { slug: string }) {
  const { sidebarCollapsed } = useAppTheme();
  if (!sidebarCollapsed) return null;
  return (
    <>
      <AppSidebarToggleButton />
      <TeamNotifications workspaceSlug={slug} />
    </>
  );
});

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
    actionsHost,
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
  const addAttachments = useRef<((files: File[]) => void) | null>(null);
  const [dragging, setDragging] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const threadRef = useRef<HTMLElement>(null);
  const threadListRef = useRef<HTMLDivElement>(null);
  const threadAtBottom = useRef(true);
  const viewedMaxRef = useRef(0);
  const stickToBottomRef = useRef(!highlightMessageId);
  const around = !appliedSearch && focusMessageId ? focusMessageId : undefined;
  const { data, error, isLoading, mutate } = useTeamMessages(workspaceSlug, roomId, {
    q: appliedSearch || undefined,
    around,
  });
  useTeamRefresh(workspaceSlug, roomId);

  const room = data?.room?.id === roomId ? data.room : undefined;
  const typingIds = useRoomTyping(workspaceSlug, roomId, room?.typing, data);
  const currentRoom = index.rooms.find((candidate) => candidate.id === roomId) ?? room;
  const messages = useMemo(() => {
    const current = redactRemoved(mergeMessages(older, data?.messages ?? []), data?.removed);
    return appliedSearch ? current.filter((message) => !message.deleted) : current;
  }, [older, data?.messages, data?.removed, appliedSearch]);
  const roots = useMemo(
    () =>
      topLevelMessages(messages, {
        direct: room?.kind === "direct",
        search: Boolean(appliedSearch),
        focus: focusMessageId,
      }),
    [messages, room?.kind, appliedSearch, focusMessageId]
  );
  const byId = useMemo(() => new Map(messages.map((m) => [m.id, m])), [messages]);
  const threadParent = threadId != null ? messages.find((message) => message.id === threadId) : undefined;
  const replies = threadId != null ? threadReplies(messages, threadId) : [];
  const links = room?.kind === "issue" ? (data?.links ?? []) : [];
  const viewingHistory = Boolean(around);

  useEffect(() => {
    setOlder([]);
    setDragging(false);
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
        refreshAfterWrite(workspaceSlug, room.id, "read");
      } catch {
        // Read receipts are best-effort while the conversation is visible.
      }
    },
    [onRoomChange, room, workspaceSlug]
  );

  useEffect(() => {
    const root = listRef.current;
    if (!root || !room || appliedSearch) return;
    const thread = threadRef.current;
    const visibilityObserver = new IntersectionObserver(
      (entries) => {
        const viewed: number[] = [];
        entries.forEach((entry) => {
          if (!entry.isIntersecting || (entry.intersectionRatio < 0.35 && entry.intersectionRect.height < 100)) return;
          if (thread && root.contains(entry.target) && getComputedStyle(thread).position === "absolute") return;
          const id = Number((entry.target as HTMLElement).dataset.messageId);
          if (Number.isInteger(id) && id > 0) viewed.push(id);
        });
        const next = nextReadPointer(viewedMaxRef.current, viewed);
        if (next > viewedMaxRef.current) {
          viewedMaxRef.current = next;
          void markRead(next);
        }
      },
      { threshold: [0, 0.05, 0.1, 0.2, 0.35] }
    );
    // The thread pane scrolls separately and is a sibling of the conversation list.
    root.querySelectorAll("[data-message-id]").forEach((node) => visibilityObserver.observe(node));
    thread?.querySelectorAll("[data-message-id]").forEach((node) => visibilityObserver.observe(node));
    return () => visibilityObserver.disconnect();
  }, [appliedSearch, markRead, messages, room, threadId]);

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

  // The live window is capped at 50, so its length alone misses new arrivals.
  // Images, clips and the composer can resize after the first paint.
  const latestId = messages.at(-1)?.id;
  useEffect(() => {
    const root = listRef.current;
    if (!root || focusMessageId || appliedSearch) return;
    const pin = () => {
      if (stickToBottomRef.current) root.scrollTop = root.scrollHeight;
    };
    pin();
    const resized = new ResizeObserver(pin);
    resized.observe(root);
    root.querySelectorAll("article").forEach((node) => resized.observe(node));
    return () => resized.disconnect();
  }, [appliedSearch, focusMessageId, latestId, roomId, messages.length]);

  useEffect(() => {
    threadAtBottom.current = true;
  }, [threadId]);

  useEffect(() => {
    const node = threadListRef.current;
    if (!node) return;
    const pin = () => {
      if (threadAtBottom.current) node.scrollTop = node.scrollHeight;
    };
    pin();
    const resized = new ResizeObserver(pin);
    resized.observe(node);
    node.querySelectorAll("article").forEach((row) => resized.observe(row));
    return () => resized.disconnect();
  }, [threadId, latestId, replies.length]);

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
    refreshAfterWrite(workspaceSlug, roomId, "chat");
  };

  const afterSend = (sent: TeamMessage) => {
    // Show the server-confirmed message immediately. Never append to a
    // search or history window or overwrite a newer edit or deletion.
    if (!around && !appliedSearch && sent.room_id === roomId) {
      void mutate((page) => {
        if (!page || page.room.id !== roomId || page.messages.some((row) => row.id === sent.id)) return page;
        return { ...page, messages: mergeMessages(page.messages, [sent]) };
      }, { revalidate: false });
    }
    refreshAfterWrite(workspaceSlug, roomId, "chat");
  };

  const navigation = onBack && <RoomNavigation slug={workspaceSlug} />;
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
        {navigation}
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

  const pinned = currentRoom?.pinned ?? room.pinned;
  const muted = currentRoom?.muted ?? room.muted;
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
  const typing = presenceLabel(index.people, typingIds, index.me, "typing");
  const working = presenceLabel(index.people, room.working, index.me, "working");
  const docked = peer && actionsHost;
  const actions = (
    <div className="flex shrink-0 items-center gap-1">
      {docked && navigation}
      <IconButton
        aria-label="Search messages"
        aria-pressed={searchOpen}
        title="Search messages"
        variant="ghost"
        size="sm"
        icon={<Icon icon={SearchOutline} />}
        onClick={() => setSearchOpen((open) => !open)}
      />
      {!docked && !compact && (
        <div className="sm:hidden">
          <Menu>
            <MenuTrigger
              render={
                <IconButton
                  size="md"
                  variant="ghost"
                  aria-label="Conversation options"
                  icon={<Icon icon={MoreHorizontalOutline} />}
                />
              }
            />
            <MenuContent align="end">
              <MenuItem
                label={pinned ? "Unpin conversation" : "Pin conversation"}
                onClick={() => void preference({ pinned: !pinned })}
              />
              <MenuItem label={muted ? "Unmute" : "Mute"} onClick={() => void preference({ muted: !muted })} />
              {room.kind === "group" && room.can_manage && onManageGroup && (
                <MenuItem label="Manage" onClick={onManageGroup} />
              )}
            </MenuContent>
          </Menu>
        </div>
      )}
      <div className={cn("items-center gap-1", docked || compact ? "flex" : "hidden sm:flex")}>
        <IconButton
          aria-label={pinned ? "Unpin conversation" : "Pin conversation"}
          title={pinned ? "Unpin conversation" : "Pin conversation"}
          aria-pressed={pinned}
          variant="ghost"
          size="md"
          icon={<Icon icon={pinned ? UnpinOutline : PinOutline} />}
          onClick={() => void preference({ pinned: !pinned })}
        />
        <Button
          variant="secondary"
          size="sm"
          stretch="auto"
          label={muted ? "Unmute" : "Mute"}
          onClick={() => void preference({ muted: !muted })}
        />
        {room.kind === "group" && room.can_manage && onManageGroup && (
          <Button variant="secondary" size="sm" stretch="auto" label="Manage" onClick={onManageGroup} />
        )}
      </div>
    </div>
  );

  return (
    <div
      className="relative flex h-full min-h-0 flex-col overflow-hidden bg-surface-1"
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes("Files") || !event.currentTarget.contains(event.target as Node)) return;
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = addAttachments.current ? "copy" : "none";
        setDragging(Boolean(addAttachments.current));
      }}
      onDragLeave={(event) => {
        if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setDragging(false);
      }}
      onDrop={(event) => {
        setDragging(false);
        if (!event.currentTarget.contains(event.target as Node)) return;
        const files = attachmentFiles(event.dataTransfer);
        if (!files.length && !event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        event.stopPropagation();
        addAttachments.current?.(files);
      }}
    >
      {dragging && (
        <div
          role="status"
          className="pointer-events-none absolute inset-2 z-20 grid place-items-center rounded-xl border-2 border-dashed border-accent-strong bg-surface-1/90 p-4 text-center text-body-md-medium text-accent-primary"
        >
          {threadParent ? "Drop files to attach to this thread" : "Drop files to attach to your message"}
        </div>
      )}
      {docked && actionsHost ? (
        createPortal(actions, actionsHost)
      ) : (
        <header
          className={cn(
            "flex shrink-0 items-center justify-between gap-1 border-b border-subtle sm:gap-3",
            compact || peer ? "px-3 py-2" : "px-4 py-3"
          )}
        >
          <div className="flex min-w-0 flex-1 items-center gap-1">
            {back}
            {navigation}
            {peer && (
              <Avatar
                size="md"
                src={getFileURL(personById(index.people, peer)?.avatar ?? "")}
                alt=""
                fallback={title[0]?.toUpperCase()}
              />
            )}
            <div className={cn("min-w-0", peer && "pl-1.5")}>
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
                {working ||
                  typing ||
                  (peer
                    ? personById(index.people, peer)?.role || context
                    : `${context} · ${room.members.length} members`)}
              </p>
            </div>
          </div>
          {actions}
        </header>
      )}
      {searchOpen && (
        <form
          className="flex w-full min-w-0 items-center gap-2 border-b border-subtle px-3 py-2"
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
              replyCount={threadReplies(messages, message.id).filter((reply) => !reply.deleted).length}
              searchHit={Boolean(appliedSearch)}
              onOpenProfile={onOpenProfile}
              parent={message.parent_id ? byId.get(message.parent_id) : undefined}
              onOpenParent={message.parent_id ? () => jumpToMessage(message.parent_id!) : undefined}
              onReply={() =>
                setThreadId(message.parent_id && byId.has(message.parent_id) ? message.parent_id : message.id)
              }
              onOpenHit={() => jumpToMessage(message.id)}
              onShare={(excerpt) => setShare({ messageId: message.id, excerpt })}
              onChanged={afterWrite}
            />
          ))}
        </div>

        {threadParent && (
          <aside
            ref={threadRef}
            className="absolute inset-0 z-10 flex min-h-0 w-full flex-col border-l border-subtle bg-surface-1 md:static md:w-80 md:max-w-sm"
          >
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
            <div
              ref={threadListRef}
              className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-3 py-2"
              onScroll={(event) => {
                const node = event.currentTarget;
                threadAtBottom.current = node.scrollHeight - node.scrollTop - node.clientHeight < 48;
              }}
            >
              <MessageCard
                workspaceSlug={workspaceSlug}
                index={index}
                room={room}
                inThread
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
                  inThread
                  message={reply}
                  highlighted={focusMessageId === reply.id}
                  replyCount={0}
                  onOpenProfile={onOpenProfile}
                  onShare={(excerpt) => setShare({ messageId: reply.id, excerpt })}
                  onChanged={afterWrite}
                />
              ))}
            </div>
            {!threadParent.deleted && (
              <Composer
                key={`thread-${room.id}-${threadParent.id}`}
                attachmentRef={addAttachments}
                workspaceSlug={workspaceSlug}
                index={index}
                room={room}
                parentId={threadParent.id}
                assetReply={threadParent.request?.kind === "asset" && threadParent.request.recipient_id === index.me}
                onSent={(sent) => {
                  threadAtBottom.current = true;
                  return afterSend(sent);
                }}
              />
            )}
          </aside>
        )}
      </div>

      {docked && (working || typing) && (
        <p role="status" className="px-4 pb-1 text-body-xs-regular text-secondary">
          {working || typing}
        </p>
      )}
      {!threadParent && (
        <Composer
          key={`room-${room.id}`}
          attachmentRef={addAttachments}
          workspaceSlug={workspaceSlug}
          index={index}
          room={room}
          onSent={(sent) => {
            stickToBottomRef.current = true;
            return afterSend(sent);
          }}
        />
      )}

      {share && !byId.get(share.messageId)?.deleted && (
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
  inThread?: boolean;
  parent?: TeamMessage;
  onOpenParent?: () => void;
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
    inThread,
    parent,
    onOpenParent,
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
  const [toolsOpen, setToolsOpen] = useState(false);
  const [linking, setLinking] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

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
    setDeleting(true);
    try {
      await teamClient.actOnMessage(workspaceSlug, message.id, { delete: true }).catch((error) => {
        // Someone else already removed it, or access ended. Refreshing shows which.
        if (errorStatus(error) !== 404) throw error;
      });
      setConfirmingDelete(false);
      await onChanged();
    } catch (error) {
      setToast({ type: "error", title: "Could not delete", message: errorDetail(error) });
    } finally {
      setDeleting(false);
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
      id={inThread ? `team-thread-message-${message.id}` : `team-message-${message.id}`}
      data-message-id={message.id}
      className={cn(
        "group/message relative mb-1 shrink-0 rounded-md px-2 py-1.5 hover:bg-layer-1",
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
            <time
              className="text-caption-md-regular text-tertiary"
              dateTime={message.created_at}
              title={fullLabel.format(new Date(message.created_at))}
            >
              {messageTime(message.created_at)}
              {message.edited_at && !message.deleted ? " · edited" : ""}
            </time>
            {room.kind === "direct" && onReply && replyCount > 0 && (
              <button
                type="button"
                className="text-body-xs-regular text-tertiary hover:text-accent-primary hover:underline"
                onClick={onReply}
              >
                {replyCountLabel(replyCount)}
              </button>
            )}
            {mentioned && room.kind !== "direct" && <Badge variant="brand" size="xs" label="Mentioned you" />}
            {!message.deleted && (
              <button
                type="button"
                aria-label="Message actions"
                aria-expanded={toolsOpen}
                onClick={() => setToolsOpen((current) => !current)}
                className="ml-auto grid h-6 w-8 place-items-center self-center rounded text-secondary hover:bg-layer-1-hover md:pointer-fine:hidden"
              >
                {toolsOpen ? <CloseOutline className="size-4" /> : <MoreHorizontalOutline className="size-4" />}
              </button>
            )}
          </div>
          {onOpenParent && (
            <button
              type="button"
              onClick={onOpenParent}
              className="my-1 block max-w-full truncate border-l-2 border-subtle pl-2 text-left text-body-xs-regular text-secondary hover:text-primary"
            >
              {parent && !parent.deleted
                ? `Reply to ${personById(index.people, parent.author_id)?.name ?? "Member"} · ${parent.text.slice(0, 96) || "Attachment"}`
                : "View original message"}
            </button>
          )}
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
                      <AttachmentLink name={file.name} href={href} kind="image" className="block w-fit max-w-full">
                        <img
                          src={href}
                          alt={file.name}
                          className="max-h-48 max-w-full rounded-md border border-subtle"
                        />
                      </AttachmentLink>
                    ) : null}
                    {isVideoType(file.type, file.name) && href ? (
                      <video
                        className="max-h-56 max-w-full rounded-md border border-subtle bg-layer-1"
                        controls
                        muted
                        aria-label={file.name}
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

          <div className="flex flex-wrap items-center gap-1">
            {room.kind !== "direct" && onReply && replyCount > 0 && (
              <Button variant="ghost" size="sm" stretch="auto" label={replyCountLabel(replyCount)} onClick={onReply} />
            )}
            <div
              className={cn(
                "md:pointer-fine:shadow-sm mt-1 flex-wrap items-center gap-1 md:pointer-fine:absolute md:pointer-fine:top-0 md:pointer-fine:right-1 md:pointer-fine:z-10 md:pointer-fine:mt-0 md:pointer-fine:flex md:pointer-fine:rounded-lg md:pointer-fine:border md:pointer-fine:border-subtle md:pointer-fine:bg-surface-1 md:pointer-fine:px-1 md:pointer-fine:opacity-0 md:pointer-fine:group-focus-within/message:opacity-100 md:pointer-fine:group-hover/message:opacity-100",
                toolsOpen ? "flex" : "hidden",
                message.deleted && "invisible"
              )}
            >
              {!message.deleted &&
                QUICK_REACTIONS.map((emoji) => (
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
              {!message.deleted && onReply && replyCount === 0 && (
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
                    {canDeleteMessage(message, index) && (
                      <MenuItem
                        icon={<Icon icon={DeleteOutline} />}
                        label="Delete"
                        onClick={() => setConfirmingDelete(true)}
                      />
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
          {confirmingDelete && !message.deleted && (
            <ConfirmDialog
              isOpen
              isSubmitting={deleting}
              title="Delete message"
              content={`${mine ? "Your message" : `The message from ${author?.name ?? "Member"}`} and its attachments will be removed for everyone in this conversation. This can't be undone.`}
              handleClose={() => setConfirmingDelete(false)}
              handleSubmit={remove}
            />
          )}
        </div>
      </div>
    </article>
  );
}

function MentionText(props: { workspaceSlug: string; text: string; people: TeamIndex["people"]; mentions: string[] }) {
  const { workspaceSlug, text, people, mentions } = props;
  let offset = 0;
  const names = mentions.map((id) => personById(people, id)?.name).filter((name): name is string => Boolean(name));
  return (
    <>
      {messageTextParts(text, names).map((part) => {
        const key = `${part.kind}-${offset}`;
        offset += part.value.length;
        if (part.kind === "mention") {
          return (
            <span key={key} className="rounded bg-layer-1 px-0.5 text-accent-primary">
              {part.value}
            </span>
          );
        }
        if (part.kind === "item") {
          return (
            <Link key={key} href={itemPath(workspaceSlug, part.identifier)} className="text-accent-primary underline">
              {part.value}
            </Link>
          );
        }
        return <span key={key}>{part.value}</span>;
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
          return ok;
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
  attachmentRef: React.Ref<(incoming: File[]) => void>;
  workspaceSlug: string;
  index: TeamIndex;
  room: TeamRoom;
  parentId?: number;
  assetReply?: boolean;
  onSent: (sent: TeamMessage) => Promise<void> | void;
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
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const recipients = index.people.filter((person) => person.id !== index.me && room.members.includes(person.id));
  useEffect(() => {
    const input = composerRef.current;
    if (input) {
      input.style.height = "auto";
      input.style.height = Math.min(input.scrollHeight, 128) + "px";
    }
  }, [text]);
  const { maxFileSize } = useFileSize();
  const attach = (incoming: File[]) => {
    if (sending) return;
    const next = [...files, ...incoming];
    const problem = incoming.length ? attachmentProblem(next, maxFileSize) : "empty";
    if (problem) {
      const errors = {
        count: "Attach up to eight files per message.",
        empty: "Choose nonempty files instead of folders.",
        size: `Keep the combined attachments under ${convertBytesToSize(maxFileSize)}.`,
      };
      setToast({ type: "error", title: "Could not attach files", message: errors[problem] });
      return;
    }
    setFiles(next);
    composerRef.current?.focus({ preventScroll: true });
  };
  // Only one composer is mounted. A thread receives drops while its reply box is open.
  useImperativeHandle(props.attachmentRef, () => attach);
  const typingTimer = useRef<number | null>(null);
  const mention = mentionQueryAtCursor(text, cursor);
  const mentionPeople = mention
    ? filterPeople(
        index.people.filter((person) => room.members.includes(person.id)),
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
    if (typingTimer.current) return;
    void teamClient.pingTyping(workspaceSlug, room.id).catch(() => undefined);
    typingTimer.current = window.setTimeout(() => {
      typingTimer.current = null;
    }, 3500);
  };

  const send = async () => {
    const body = text.trim();
    if ((!body && files.length === 0) || sending) return;
    if (request && !recipientId) {
      setToast({ type: "error", title: "Pick a recipient", message: "Requests need someone to answer." });
      return;
    }
    if (typingTimer.current) window.clearTimeout(typingTimer.current);
    typingTimer.current = null;
    setSending(true);
    try {
      const sent = await teamClient.sendMessage(workspaceSlug, room.id, {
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
      await onSent(sent);
    } catch (error) {
      setToast({ type: "error", title: "Could not send", message: errorDetail(error) });
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="shrink-0 px-3 pt-2 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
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
          {files.map((file, position) => (
            <li
              key={`${file.name}-${file.size}-${position}`}
              className="flex max-w-full items-center gap-1 rounded-md bg-layer-1 px-2 py-1"
            >
              {isImageType(file.type) ? <UploadPreview file={file} /> : null}
              <span className="max-w-32 truncate text-body-xs-regular">{file.name}</span>
              <button
                type="button"
                aria-label={`Remove ${file.name}`}
                disabled={sending}
                onClick={() => setFiles((current) => current.filter((_, i) => i !== position))}
              >
                <CloseOutline className="size-3.5" />
              </button>
            </li>
          ))}
        </ul>
      )}
      <div
        data-composer
        className="shadow-xs rounded-xl border border-subtle bg-layer-1 px-2 py-1.5 focus-within:border-strong"
      >
        {request && (
          <div className="mb-1 flex min-w-0 items-center gap-2 border-b border-subtle px-1 pt-1 pb-2 text-body-xs-medium text-secondary">
            <span className="shrink-0 capitalize">{request} for</span>
            <div className="relative max-w-56 min-w-0 flex-1">
              <select
                className="h-7 w-full appearance-none truncate rounded-md border border-subtle bg-surface-1 pr-7 pl-2 text-body-xs-medium text-primary"
                value={recipientId}
                aria-label="Request recipient"
                onChange={(event) => setRecipientId(event.target.value)}
              >
                <option value="">Choose a person</option>
                {recipients.map((person) => (
                  <option key={person.id} value={person.id}>
                    {person.name}
                  </option>
                ))}
              </select>
              <ChevronDownOutline
                className="pointer-events-none absolute top-1/2 right-2 size-3 -translate-y-1/2"
                aria-hidden
              />
            </div>
            <button
              type="button"
              aria-label="Cancel request"
              className="ml-auto grid size-6 shrink-0 place-items-center rounded hover:bg-layer-1-hover"
              onClick={() => {
                setRequest("");
                setRecipientId("");
                composerRef.current?.focus();
              }}
            >
              <CloseOutline className="size-3.5" />
            </button>
          </div>
        )}
        <div className="flex min-w-0 items-center gap-1.5">
          <input
            ref={fileRef}
            type="file"
            multiple
            className="hidden"
            onChange={(event) => {
              const picked = Array.from(event.currentTarget.files ?? []);
              if (picked.length) attach(picked);
              event.target.value = "";
            }}
          />
          <IconButton
            aria-label="Attach files"
            title="Attach files"
            variant="ghost"
            size="md"
            icon={<Icon icon={AttachOutline} />}
            disabled={sending}
            onClick={() => fileRef.current?.click()}
          />
          <textarea
            ref={composerRef}
            readOnly={sending}
            onPaste={(event) => {
              const pasted = attachmentFiles(event.clipboardData);
              if (!pasted.length) return;
              event.preventDefault();
              attach(pasted);
            }}
            rows={1}
            className="max-h-32 min-h-8 min-w-0 flex-1 resize-none border-0 bg-transparent px-1 py-1.5 text-body-sm-regular leading-5 text-primary outline-none placeholder:text-tertiary"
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
          <label
            className={cn(
              "relative flex h-8 shrink-0 items-center justify-center gap-0.5 rounded-md px-1.5 text-secondary focus-within:ring-2 focus-within:ring-accent-strong hover:bg-layer-1-hover",
              request && "text-accent-primary"
            )}
            title="Message or request"
          >
            <ChatOutline className="size-4" aria-hidden />
            <ChevronDownOutline className="size-3" aria-hidden />
            <select
              className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
              value={request}
              aria-label="Request type"
              onChange={(event) => {
                setRequest(event.target.value as typeof request);
                setRecipientId(event.target.value && recipients.length === 1 ? recipients[0].id : "");
                composerRef.current?.focus();
              }}
            >
              <option value="">Message</option>
              <option value="question">Question</option>
              <option value="asset">Asset</option>
              <option value="review">Review</option>
              <option value="decision">Decision</option>
            </select>
          </label>
          <IconButton
            aria-label="Send message"
            title="Send message"
            variant="primary"
            size="md"
            icon={<Icon icon={TopArrowOutline} />}
            disabled={sending || (!text.trim() && files.length === 0)}
            onClick={() => void send()}
          />
        </div>
      </div>
    </div>
  );
}
