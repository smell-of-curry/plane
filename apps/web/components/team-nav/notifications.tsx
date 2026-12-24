/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { mutate } from "swr";
import { Popover, PopoverContent, PopoverTrigger } from "@makeplane/propel/components/popover";
import { Badge } from "@makeplane/propel/components/badge";
import { SubscribeOutline } from "@makeplane/propel/icons";
import { setToast } from "@plane/blocks/toast";
import { useTranslation } from "@plane/i18n";
import { useAppTheme } from "@/hooks/store/use-app-theme";
import { teamClient } from "../team/client";
import { teamNavService } from "./api";
import {
  peopleHref,
  personName,
  teamIndexKey,
  buildNotificationItems,
  canClearNotificationCount,
  notificationBadgeCount,
  markRoomReadId,
  notificationItemHref,
  peopleSettingsHref,
  roomToastTitle,
  roomUnreadIncreases,
  shouldInAppToast,
  shouldOsNotify,
  snapshotRoomUnread,
  osNotificationBody,
  activeRoomIdFromPath,
  inQuietHours,
  type NotificationItem,
} from "./helpers";
import { useTeamIndex } from "./use-team-index";
import type { TTeamIndex } from "./types";

type Props = {
  workspaceSlug: string;
};

function notificationPermission(): NotificationPermission | "unsupported" {
  if (typeof window === "undefined" || !("Notification" in window)) return "unsupported";
  return Notification.permission;
}

function NotificationRow({
  workspaceSlug,
  index,
  item,
  onNavigate,
}: {
  workspaceSlug: string;
  index: TTeamIndex;
  item: NotificationItem;
  onNavigate: () => void;
}) {
  const href = notificationItemHref(workspaceSlug, item);
  const label =
    item.kind === "room"
      ? roomToastTitle(item.room, index.people, index.me)
      : item.kind === "request"
        ? `${personName(index.people, item.request.author_id)} · ${item.request.kind}`
        : item.alert.kind;
  const detail =
    item.kind === "room"
      ? item.room.preview || `${item.room.unread} unread`
      : item.kind === "request"
        ? item.request.text
        : item.alert.text;

  const acknowledge = async () => {
    try {
      if (item.kind === "room") {
        const readId = markRoomReadId(item.room);
        if (readId != null) {
          await teamClient.updateRoom(workspaceSlug, item.room.id, { read: readId });
        }
      } else if (item.kind === "alert") {
        await teamNavService.acknowledgeAlert(workspaceSlug, item.alert.id);
      }
      await mutate(teamIndexKey(workspaceSlug));
    } catch {
      setToast({ type: "error", title: "Could not mark as read", message: "Try again in a moment." });
    }
  };

  return (
    <li className="flex items-center gap-1">
      <Link
        href={href}
        onClick={() => {
          onNavigate();
          if (item.kind === "alert") void acknowledge();
        }}
        className="flex min-w-0 flex-1 flex-col gap-0.5 rounded-md px-2 py-2 text-left hover:bg-layer-1-hover focus-visible:ring-2 focus-visible:ring-accent-strong focus-visible:outline-none"
      >
        <span className="truncate text-body-xs-semibold text-primary">
          {label}
          {item.kind === "room" && ` · ${item.room.unread}`}
        </span>
        <span className="line-clamp-2 text-body-xs-regular text-tertiary">{detail}</span>
      </Link>
      {item.kind === "room" && markRoomReadId(item.room) && (
        <button
          type="button"
          onClick={() => void acknowledge()}
          className="shrink-0 rounded px-2 py-1 text-caption-md-medium text-accent-primary hover:bg-layer-1-hover"
          aria-label={`Mark ${label} read`}
        >
          Mark read
        </button>
      )}
    </li>
  );
}

function showBrowserNotice(slug: string, onOpen: () => void) {
  const notice = new Notification("Plane", { body: osNotificationBody(), tag: `plane-${slug}` });
  function close() {
    notice.removeEventListener("click", open);
    notice.close();
  }
  function open() {
    window.focus();
    onOpen();
    close();
  }
  notice.addEventListener("click", open, { once: true });
  return close;
}

export function TeamNotificationEffects({ workspaceSlug }: Props) {
  const { data: index } = useTeamIndex(workspaceSlug);
  const router = useRouter();
  const activeRoomId = activeRoomIdFromPath(usePathname());
  const unreadSnapRef = useRef<Map<string, number> | null>(null);
  const activeNotice = useRef<{ roomId: string; close: () => void } | null>(null);
  useEffect(() => () => activeNotice.current?.close(), []);
  useEffect(() => {
    if (!index) return;
    const snap = snapshotRoomUnread(index.rooms);
    const increases = roomUnreadIncreases(unreadSnapRef.current, index.rooms);
    unreadSnapRef.current = snap;
    if (
      activeNotice.current &&
      !index.rooms.some((room) => room.id === activeNotice.current?.roomId && room.unread && !room.muted)
    ) {
      activeNotice.current.close();
      activeNotice.current = null;
    }
    const increase = increases.find((row) => document.hidden || shouldInAppToast(row, activeRoomId));
    if (!increase || inQuietHours(index.preferences, index.people.find((person) => person.id === index.me)?.timezone))
      return;
    if (!document.hidden) {
      setToast({
        type: "info",
        title: roomToastTitle(increase.room, index.people, index.me),
        message: increase.room.preview || "New messages in this conversation.",
      });
    } else if (shouldOsNotify(index.preferences.push, notificationPermission(), document.hidden)) {
      try {
        activeNotice.current?.close();
        const roomId = increase.room.id;
        activeNotice.current = {
          roomId,
          close: showBrowserNotice(workspaceSlug, () => router.push(peopleHref(workspaceSlug, roomId))),
        };
      } catch {
        // Browser may only support service worker notifications.
      }
    }
  }, [index, activeRoomId, workspaceSlug, router]);
  return null;
}

export function TeamNotifications({ workspaceSlug }: Props) {
  const { t } = useTranslation();
  const { toggleSidebar } = useAppTheme();
  const { data: index } = useTeamIndex(workspaceSlug);
  const [open, setOpen] = useState(false);
  const [clearing, setClearing] = useState(false);
  const onNavigate = () => {
    setOpen(false);
    if (window.innerWidth < 768) toggleSidebar(true);
  };
  const markAllRead = async () => {
    if (clearing) return;
    setClearing(true);
    try {
      await teamNavService.markAllNotificationsRead(workspaceSlug);
      await mutate(teamIndexKey(workspaceSlug));
    } catch {
      setToast({
        type: "error",
        title: t("something_went_wrong_please_try_again"),
      });
    } finally {
      setClearing(false);
    }
  };
  if (!index) return null;
  const items = buildNotificationItems(index);
  const count = notificationBadgeCount(index);
  const canClear = canClearNotificationCount(index);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            className="relative grid size-7 shrink-0 cursor-pointer place-items-center rounded-md text-secondary hover:bg-layer-1-hover hover:text-primary focus-visible:ring-2 focus-visible:ring-accent-strong focus-visible:outline-none"
            title="Team notifications"
            aria-label={count > 0 ? `Team notifications, ${count} items` : "Team notifications"}
          />
        }
      >
        <SubscribeOutline aria-hidden className="size-4" />
        {count > 0 && (
          <span className="absolute -top-1 -right-1 flex min-w-4 items-center justify-center rounded-full bg-accent-primary px-1 text-[10px] leading-4 font-semibold text-white">
            {count > 99 ? "99+" : count}
          </span>
        )}
      </PopoverTrigger>
      <PopoverContent variant="rich" side="bottom" align="start" sideOffset={8} data-prevent-outside-click>
        <div className="w-80 max-w-[calc(100vw-2rem)]">
          <div className="flex items-center justify-between gap-2 border-b border-subtle px-3 py-2">
            <h2 className="text-body-sm-semibold text-primary">Notifications</h2>
            <div className="flex items-center gap-2">
              {canClear && (
                <button
                  type="button"
                  disabled={clearing}
                  onClick={() => void markAllRead()}
                  className="rounded px-1.5 py-0.5 text-caption-md-medium text-accent-primary hover:bg-layer-1-hover focus-visible:ring-2 focus-visible:ring-accent-strong focus-visible:outline-none disabled:opacity-60"
                  aria-label={t("notification.options.mark_all_as_read")}
                >
                  {t("notification.options.mark_all_as_read")}
                </button>
              )}
              {count > 0 && <Badge variant="brand" size="xs" label={String(count > 99 ? "99+" : count)} />}
            </div>
          </div>
          {items.length === 0 ? (
            <p className="px-3 py-4 text-body-xs-regular text-tertiary">You are all caught up.</p>
          ) : (
            <ul className="flex max-h-80 flex-col gap-px overflow-y-auto p-1" aria-label="Team notifications">
              {items.map((item) => (
                <NotificationRow
                  key={item.id}
                  workspaceSlug={workspaceSlug}
                  index={index}
                  item={item}
                  onNavigate={onNavigate}
                />
              ))}
            </ul>
          )}
          <div className="border-t border-subtle px-3 py-2">
            <Link
              href={peopleSettingsHref(workspaceSlug)}
              onClick={onNavigate}
              className="text-body-xs-medium text-accent-primary hover:underline focus-visible:ring-2 focus-visible:ring-accent-strong focus-visible:outline-none"
            >
              Notification settings
            </Link>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}
