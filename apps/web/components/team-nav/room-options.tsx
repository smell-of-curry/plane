/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import type { RefObject } from "react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Icon } from "@makeplane/propel/components/icon";
import { IconButton } from "@makeplane/propel/components/icon-button";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "@makeplane/propel/components/menu";
import {
  CloseOutline,
  MoreHorizontalOutline,
  PinOutline,
  SubscribeOutline,
  UnpinOutline,
  UnsubscribeOutline,
} from "@makeplane/propel/icons";
import type { TContextMenuItem } from "@plane/blocks/context-menu";
import { ContextMenu, getRenderableItems, resolveItemVariant } from "@plane/blocks/context-menu";
import { setToast } from "@plane/blocks/toast";
import { usePlatformOS } from "@plane/hooks";
import { cn } from "@plane/utils";
import { saveSidebarHide, updateRoomFlags } from "./sidebar-controls";
import type { TTeamRoom } from "./types";

type RoomOptionsProps = {
  slug: string;
  name: string;
  room: TTeamRoom;
  parentRef: RefObject<HTMLElement | null>;
  directory?: boolean;
};

export function RoomOptions({ slug, name, room, parentRef, directory = false }: RoomOptionsProps) {
  const { isMobile } = usePlatformOS();
  const [menuOpen, setMenuOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const node = parentRef.current;
    if (!node) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.shiftKey && event.key === "F10") {
        event.preventDefault();
        event.stopPropagation();
        setMenuOpen(true);
      }
    };
    node.addEventListener("keydown", onKeyDown);
    return () => node.removeEventListener("keydown", onKeyDown);
  }, [parentRef]);

  const run = useCallback(
    async (action: () => Promise<void>) => {
      if (busy) return;
      setBusy(true);
      try {
        await action();
      } catch {
        setToast({ type: "error", title: "Could not update conversation", message: "Try again in a moment." });
      } finally {
        setBusy(false);
      }
    },
    [busy]
  );

  const items: TContextMenuItem[] = useMemo(
    () => [
      {
        key: "pin",
        title: room.pinned ? "Unpin" : "Pin",
        icon: room.pinned ? UnpinOutline : PinOutline,
        action: () => void run(() => updateRoomFlags(slug, room.id, { pinned: !room.pinned })),
      },
      {
        key: "mute",
        title: room.muted ? "Unmute" : "Mute",
        icon: room.muted ? SubscribeOutline : UnsubscribeOutline,
        action: () => void run(() => updateRoomFlags(slug, room.id, { muted: !room.muted })),
      },
      {
        key: "hide",
        title: directory ? "Hide conversation" : "Remove from sidebar",
        icon: CloseOutline,
        action: () => void run(() => saveSidebarHide(slug, room.id, true)),
      },
    ],
    [room.id, room.muted, room.pinned, run, slug, directory]
  );

  const menuItems = useMemo(
    () =>
      items.map((item) => ({
        ...item,
        action: () => {
          item.action();
          setMenuOpen(false);
        },
      })),
    [items]
  );

  return (
    <>
      <ContextMenu parentRef={parentRef} items={menuItems} />
      <div
        className={cn(
          !directory &&
            "absolute top-1/2 left-2 z-1 -translate-y-1/2 rounded bg-surface-1 opacity-0 group-focus-within/contact:opacity-100 group-hover/contact:opacity-100 [@media(pointer:coarse)]:opacity-100",
          (isMobile || menuOpen) && "opacity-100"
        )}
      >
        <Menu open={menuOpen} onOpenChange={setMenuOpen}>
          <MenuTrigger
            render={
              <IconButton
                type="button"
                variant="ghost"
                size="xs"
                disabled={busy}
                icon={<Icon icon={MoreHorizontalOutline} />}
                aria-label={`More actions for ${name}`}
              />
            }
          />
          <MenuContent side="bottom" align="end">
            {getRenderableItems(menuItems).map((item) => (
              <MenuItem
                key={item.key}
                variant={resolveItemVariant(item)}
                icon={item.icon ? <Icon icon={item.icon} /> : undefined}
                label={item.title ?? ""}
                disabled={busy || item.disabled}
                onClick={() => {
                  item.action();
                }}
              />
            ))}
          </MenuContent>
        </Menu>
      </div>
    </>
  );
}
