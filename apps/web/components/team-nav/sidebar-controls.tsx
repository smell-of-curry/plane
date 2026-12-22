/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useState } from "react";
import { mutate } from "swr";
import { PinFilled, PinOutline } from "@makeplane/propel/icons";
import { setToast } from "@plane/blocks/toast";
import { cn } from "@plane/utils";
import { teamClient } from "../team/client";
import { refreshTeamIndex } from "../team/hooks";
import { teamNavService } from "./api";
import { teamIndexKey } from "./helpers";
import type { SidebarPatch, TTeamIndex } from "./types";

export async function saveOrder(slug: string, patch: SidebarPatch) {
  try {
    await mutate<TTeamIndex | undefined>(
      teamIndexKey(slug),
      async (current) => {
        const sidebar = await teamNavService.saveSidebar(slug, patch);
        return current && { ...current, sidebar };
      },
      {
        optimisticData: (current) =>
          current?.sidebar ? { ...current, sidebar: { ...current.sidebar, ...patch } } : current,
        rollbackOnError: true,
        revalidate: true,
      }
    );
  } catch {
    setToast({ type: "error", title: "Could not save your sidebar", message: "Refresh the page and try again." });
  }
}

export async function saveSidebarHide(slug: string, roomId: string, hidden: boolean) {
  try {
    await mutate<TTeamIndex | undefined>(
      teamIndexKey(slug),
      async (current) => {
        const sidebar = await teamNavService.saveSidebar(slug, {
          hide: { room: roomId, hidden },
        });
        return current && { ...current, sidebar };
      },
      { rollbackOnError: true, revalidate: true }
    );
  } catch {
    setToast({ type: "error", title: "Could not update sidebar", message: "Refresh the page and try again." });
  }
}

export async function updateRoomFlags(slug: string, roomId: string, patch: { pinned?: boolean; muted?: boolean }) {
  await teamClient.updateRoom(slug, roomId, patch);
  await refreshTeamIndex(slug);
}

type PinProps = { slug: string; name: string; pinned: boolean; roomId?: string; personId?: string };

export function PinButton({ slug, name, pinned, roomId, personId }: PinProps) {
  const [busy, setBusy] = useState(false);
  const PinIcon = pinned ? PinFilled : PinOutline;
  const label = (pinned ? "Unpin " : "Pin ") + name;
  const toggle = async () => {
    if (busy) return;
    setBusy(true);
    try {
      if (roomId) {
        await updateRoomFlags(slug, roomId, { pinned: !pinned });
      } else if (personId) {
        await teamNavService.saveSidebar(slug, { pin: { person: personId, pinned: !pinned } });
        await mutate(teamIndexKey(slug));
      }
    } catch {
      setToast({ type: "error", title: "Could not update pin", message: "Try again in a moment." });
    } finally {
      setBusy(false);
    }
  };
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      aria-pressed={pinned}
      disabled={busy}
      className={cn(
        "grid size-7 shrink-0 cursor-pointer opacity-0 group-hover/contact:opacity-100 group-focus-within/contact:opacity-100 [@media(hover:none)]:opacity-100 [@media(pointer:coarse)]:opacity-100 place-items-center rounded-md hover:bg-layer-2-hover focus-visible:ring-2 focus-visible:ring-accent-strong disabled:opacity-50",
        pinned ? "text-accent-primary" : "text-tertiary hover:text-primary"
      )}
      onClick={() => void toggle()}
    >
      <PinIcon aria-hidden className="size-4" />
    </button>
  );
}
