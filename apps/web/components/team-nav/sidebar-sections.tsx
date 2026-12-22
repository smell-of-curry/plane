/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import type { ReactNode } from "react";
import { Fragment, useRef } from "react";
import { observer } from "mobx-react";
import Link from "next/link";
import { useParams, usePathname } from "next/navigation";
import { Collapsible } from "@makeplane/propel/components/collapsible";
import { Avatar } from "@makeplane/propel/components/avatar";
import { Badge } from "@makeplane/propel/components/badge";
import { ChatOutline, DragDropOutline, MembersOutline } from "@makeplane/propel/icons";
import { Sortable } from "@plane/blocks/common";
import { cn, getFileURL, singleWorkspaceSlug } from "@plane/utils";
import { useAppTheme } from "@/hooks/store/use-app-theme";
import useLocalStorage from "@/hooks/use-local-storage";
import { AgentStatus } from "../team/agent-work";
import { useTeamIndex } from "./use-team-index";
import {
  defaultSections,
  isGroupRoom,
  moveRow,
  peopleHref,
  peopleUserHref,
  sidebarReorder,
  sidebarRowIsGroup,
  sidebarRows,
  sidebarSectionUnread,
  visibleSections,
} from "./helpers";
import type { SidebarRow } from "./helpers";
import type { SectionKey, TTeamIndex } from "./types";
import { PinButton, saveOrder } from "./sidebar-controls";
import { RoomOptions } from "./room-options";

function UnreadBadge({ count }: { count: number }) {
  if (count <= 0) return null;
  return <Badge variant="brand" size="xs" label={count > 99 ? "99+" : String(count)} />;
}

type SectionProps = { slug: string; kind: "people" | "groups"; index: TTeamIndex; onNavigate: () => void };

type SidebarContactRowProps = {
  slug: string;
  kind: "people" | "groups";
  item: SidebarRow;
  person?: TTeamIndex["people"][number];
  faces: TTeamIndex["people"];
  index: number;
  rows: SidebarRow[];
  path: string;
  onNavigate: () => void;
  reorder: (items: SidebarRow[]) => void;
};

function SidebarContactRow({
  slug,
  kind,
  item,
  person,
  faces,
  index: i,
  rows,
  path,
  onNavigate,
  reorder,
}: SidebarContactRowProps) {
  const people = kind === "people";
  const rowRef = useRef<HTMLDivElement>(null);
  const { room, id, label, avatar, pinned } = item;
  const href = room ? peopleHref(slug, room.id) : peopleUserHref(slug, id);
  const active = room && path.split("/").includes(room.id);
  const showRoomOptions = room && isGroupRoom(room);

  return (
    <div
      ref={rowRef}
      className={cn(
        "group/contact relative flex min-w-0 items-center rounded-md pr-0.5 pl-2 hover:bg-layer-1-hover",
        active && "bg-layer-1-selected"
      )}
    >
      <span
        className="absolute inset-y-0 left-0 flex cursor-grab items-center text-tertiary opacity-0 group-hover/contact:opacity-100"
        title="Drag to reorder"
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
        }}
      >
        <DragDropOutline className="size-3" aria-hidden />
      </span>
      <Link
        className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md pr-1 pl-1 text-body-sm-medium text-secondary focus-visible:ring-2 focus-visible:ring-accent-strong"
        draggable={false}
        href={href}
        title={label}
        onClick={onNavigate}
        aria-current={active ? "page" : undefined}
        aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
        onKeyDown={(event) => {
          if (!event.altKey || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
          event.preventDefault();
          const to = i + (event.key === "ArrowDown" ? 1 : -1);
          if (rows[to]?.pinned === pinned && sidebarRowIsGroup(rows[to]) === sidebarRowIsGroup(item))
            reorder(moveRow(rows, i, to));
        }}
      >
        {people && !showRoomOptions ? (
          <Avatar size="sm" src={getFileURL(avatar ?? "")} alt="" fallback={label[0]?.toUpperCase()} />
        ) : faces.length === 2 ? (
          <span aria-hidden className="relative size-6 shrink-0">
            {faces.map((face, position) => (
              <span
                key={face.id}
                className={cn("absolute rounded-full bg-layer-1 p-px", position ? "right-0 bottom-0" : "left-0 top-0")}
              >
                <Avatar
                  size="xs"
                  src={getFileURL(face.avatar ?? "")}
                  alt=""
                  fallback={face.name.slice(0, 1).toUpperCase()}
                />
              </span>
            ))}
          </span>
        ) : (
          <ChatOutline className="size-4 shrink-0" />
        )}
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {person?.automated && <AgentStatus person={person} compact />}
        <UnreadBadge count={room && !room.muted ? room.unread : 0} />
      </Link>
      <PinButton
        slug={slug}
        name={label}
        roomId={room?.id}
        personId={people && !room ? id : undefined}
        pinned={pinned}
      />
      {showRoomOptions && <RoomOptions slug={slug} name={label} room={room} parentRef={rowRef} />}
    </div>
  );
}

function ChatSection({ slug, kind, index, onNavigate }: SectionProps) {
  const path = usePathname();
  const { storedValue: open, setValue: setOpen } = useLocalStorage<boolean>(`is_team_${kind}_open`, true);
  const people = kind === "people";
  const rows = sidebarRows(index, kind, !!singleWorkspaceSlug);
  const groupUnread = people && singleWorkspaceSlug ? sidebarSectionUnread(index, "groups") : 0;
  const count = sidebarSectionUnread(index, kind) + groupUnread;
  const contacts = people ? new Map(index.people.map((person) => [person.id, person])) : null;
  const directory = peopleHref(slug);
  const reorder = (items: SidebarRow[]) => {
    if (items === rows) return;
    void saveOrder(slug, sidebarReorder(items, index.sidebar, kind, !!singleWorkspaceSlug));
  };
  return (
    <Collapsible
      placement="sidebar"
      open={open !== false}
      onOpenChange={setOpen}
      trigger={
        <span className="flex items-center gap-2 text-body-xs-semibold whitespace-nowrap text-tertiary">
          {people ? "People" : "Groups"}
          {(!singleWorkspaceSlug || open === false) && <UnreadBadge count={count} />}
        </span>
      }
    >
      <div className="flex w-full flex-col gap-px" data-team-section={kind}>
        <Sortable<SidebarRow>
          data={rows}
          onChange={reorder}
          keyExtractor={(item) => item.id}
          render={(item, i) => (
            <SidebarContactRow
              slug={slug}
              kind={kind}
              item={item}
              person={contacts?.get(item.id)}
              faces={
                sidebarRowIsGroup(item) && contacts
                  ? (item.room?.members ?? [])
                      .filter((id) => id !== index.me && contacts.has(id))
                      .slice(0, 2)
                      .flatMap((id) => contacts.get(id) ?? [])
                  : []
              }
              index={i}
              rows={rows}
              path={path}
              onNavigate={onNavigate}
              reorder={reorder}
            />
          )}
        />
        {!rows.length && (
          <Link
            href={people ? peopleHref(slug) : directory}
            onClick={onNavigate}
            className="px-3 py-1.5 text-body-xs-regular text-tertiary hover:text-primary"
          >
            {people ? "Find a teammate" : "Find a group"}
          </Link>
        )}
        {people && index.people.some((person) => person.automated) && (
          <Link
            href={directory + "?directory=agents"}
            onClick={onNavigate}
            className="flex h-8 items-center gap-2 rounded-md px-3 text-body-sm-medium text-secondary hover:bg-layer-1-hover"
          >
            <span aria-hidden className="grid size-4 shrink-0 place-items-center">
              <span className="size-2 rounded-full border-2 border-current" />
            </span>
            Agent activity
            <UnreadBadge
              count={
                index.people.filter(
                  (person) =>
                    person.automated && !person.paused && person.work?.some((task) => task.status === "running")
                ).length
              }
            />
          </Link>
        )}
        {people && (
          <Link
            href={directory}
            onClick={onNavigate}
            aria-current={/\/people\/?$/.test(path) ? "page" : undefined}
            title="Browse people and groups"
            className="flex h-8 items-center gap-2 rounded-md px-3 text-body-sm-medium text-secondary hover:bg-layer-1-hover"
          >
            <MembersOutline className="size-4 shrink-0" aria-hidden />
            View all
            <UnreadBadge count={groupUnread} />
          </Link>
        )}
      </div>
    </Collapsible>
  );
}

type Slots = { navigation: ReactNode; favorites: ReactNode; projects: ReactNode; enabled: boolean };

export const TeamSidebarSections = observer(function TeamSidebarSections({
  navigation,
  favorites,
  projects,
  enabled,
}: Slots) {
  const { workspaceSlug } = useParams();
  const slug = workspaceSlug?.toString() ?? "";
  const { toggleSidebar, toggleExtendedSidebar } = useAppTheme();
  const { data } = useTeamIndex(enabled && slug ? slug : undefined);
  const onNavigate = () => {
    if (window.innerWidth < 768) toggleSidebar(true);
    toggleExtendedSidebar(false);
  };
  const slots: Record<SectionKey, ReactNode> = {
    navigation,
    favorites,
    projects,
    groups: data && <ChatSection kind="groups" index={data} slug={slug} onNavigate={onNavigate} />,
    people: data && <ChatSection kind="people" index={data} slug={slug} onNavigate={onNavigate} />,
  };
  return (
    <>
      {visibleSections(data?.sidebar?.sections ?? defaultSections, !!singleWorkspaceSlug).map((key) => (
        <Fragment key={key}>{slots[key]}</Fragment>
      ))}
    </>
  );
});
