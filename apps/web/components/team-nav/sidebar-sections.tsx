/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useState } from "react";
import { observer } from "mobx-react";
import Link from "next/link";
import { useParams, usePathname } from "next/navigation";
import { Collapsible } from "@makeplane/propel/components/collapsible";
import { Avatar } from "@makeplane/propel/components/avatar";
import { Badge } from "@makeplane/propel/components/badge";
import { ListItem, ListItemLabel } from "@makeplane/propel/components/list";
import { ListItemLink } from "@makeplane/propel/elements/list";
import { ChatOutline, MembersOutline, PinOutline } from "@makeplane/propel/icons";
import { getFileURL } from "@plane/utils";
import { useAppTheme } from "@/hooks/store/use-app-theme";
import useLocalStorage from "@/hooks/use-local-storage";
import { TeamLive } from "./live";
import { useTeamIndex } from "./use-team-index";
import { peopleHref, peopleUserHref, roomAvatar, roomLabel, sidebarRooms, unreadTotal } from "./helpers";
import type { TTeamPerson, TTeamRoom } from "./types";

function UnreadBadge({ count }: { count: number }) {
  if (count <= 0) return null;
  return <Badge variant="brand" size="xs" label={count > 99 ? "99+" : String(count)} />;
}

function RoomRow(props: {
  workspaceSlug: string;
  room: TTeamRoom;
  people: TTeamPerson[];
  me: string;
  onNavigate: () => void;
}) {
  const { workspaceSlug, room, people, me, onNavigate } = props;
  const pathname = usePathname();
  const href = peopleHref(workspaceSlug, room.id);
  const label = roomLabel(room, people, me);
  const avatar = roomAvatar(room, people, me);
  const active = pathname.includes(`/${workspaceSlug}/people/${room.id}`);

  return (
    <ListItem density="comfortable">
      <ListItemLink
        href={href}
        render={<Link href={href} />}
        onClick={onNavigate}
        aria-current={active ? "page" : undefined}
      >
        {room.kind === "direct" ? (
          <Avatar size="sm" src={getFileURL(avatar ?? "")} alt={label} />
        ) : (
          <ChatOutline className="size-4 flex-shrink-0" />
        )}
        <ListItemLabel>{label}</ListItemLabel>
        {room.pinned && <PinOutline className="size-3 flex-shrink-0 text-placeholder" aria-label="Pinned" />}
        <UnreadBadge count={room.muted ? 0 : room.unread} />
      </ListItemLink>
    </ListItem>
  );
}

function PersonRow(props: { workspaceSlug: string; person: TTeamPerson; onNavigate: () => void }) {
  const { workspaceSlug, person, onNavigate } = props;
  const href = peopleUserHref(workspaceSlug, person.id);
  return (
    <ListItem density="comfortable">
      <ListItemLink href={href} render={<Link href={href} />} onClick={onNavigate}>
        <Avatar size="sm" src={getFileURL(person.avatar ?? "")} alt={person.name} />
        <ListItemLabel>{person.name}</ListItemLabel>
      </ListItemLink>
    </ListItem>
  );
}

export const TeamSidebarSections = observer(function TeamSidebarSections() {
  const { workspaceSlug } = useParams();
  const slug = workspaceSlug?.toString() ?? "";
  const pathname = usePathname();
  const { toggleSidebar, toggleExtendedSidebar } = useAppTheme();
  const { data } = useTeamIndex(slug || undefined);
  const { storedValue: groupsOpen, setValue: setGroupsOpen } = useLocalStorage<boolean>("is_team_groups_open", true);
  const { storedValue: peopleOpen, setValue: setPeopleOpen } = useLocalStorage<boolean>("is_team_people_open", true);
  const [groupsState, setGroupsState] = useState(groupsOpen !== false);
  const [peopleState, setPeopleState] = useState(peopleOpen !== false);

  if (!slug) return null;

  const onNavigate = () => {
    if (window.innerWidth < 768) toggleSidebar(true);
    toggleExtendedSidebar(false);
  };

  const rooms = data?.rooms ?? [];
  const people = data?.people ?? [];
  const me = data?.me ?? "";
  const groupRooms = sidebarRooms(rooms, "groups");
  const peopleRooms = sidebarRooms(rooms, "people");
  const peopleInRooms = new Set(peopleRooms.flatMap((room) => room.members.filter((id) => id !== me)));
  const extraPeople = people
    .filter((person) => person.id !== me && !peopleInRooms.has(person.id))
    .sort(
      (a, b) =>
        Number(b.automated && b.permissions.split(",").includes("work")) -
        Number(a.automated && a.permissions.split(",").includes("work"))
    )
    .slice(0, Math.max(0, 4 - peopleRooms.length));
  const groupUnread = unreadTotal(rooms.filter((room) => room.kind !== "direct"));
  const peopleUnread = unreadTotal(rooms.filter((room) => room.kind === "direct"));
  const everyoneHref = peopleHref(slug);
  const everyoneActive = pathname.replace(/\/?$/, "/") === everyoneHref;

  return (
    <>
      <TeamLive workspaceSlug={slug} />
      <Collapsible
        placement="sidebar"
        open={groupsState}
        onOpenChange={(open) => {
          setGroupsState(open);
          setGroupsOpen(open);
        }}
        trigger={
          <span className="flex items-center gap-2 text-body-xs-semibold whitespace-nowrap text-tertiary">
            Groups
            <UnreadBadge count={groupUnread} />
          </span>
        }
      >
        <div className="flex w-full flex-col gap-px">
          {groupRooms.map((room) => (
            <RoomRow key={room.id} workspaceSlug={slug} room={room} people={people} me={me} onNavigate={onNavigate} />
          ))}
        </div>
      </Collapsible>
      <Collapsible
        placement="sidebar"
        open={peopleState}
        onOpenChange={(open) => {
          setPeopleState(open);
          setPeopleOpen(open);
        }}
        trigger={
          <span className="flex items-center gap-2 text-body-xs-semibold whitespace-nowrap text-tertiary">
            People
            <UnreadBadge count={peopleUnread} />
          </span>
        }
      >
        <div className="flex w-full flex-col gap-px">
          {peopleRooms.map((room) => (
            <RoomRow key={room.id} workspaceSlug={slug} room={room} people={people} me={me} onNavigate={onNavigate} />
          ))}
          {extraPeople.map((person) => (
            <PersonRow key={person.id} workspaceSlug={slug} person={person} onNavigate={onNavigate} />
          ))}
          <ListItem density="comfortable">
            <ListItemLink
              href={everyoneHref}
              render={<Link href={everyoneHref} />}
              onClick={onNavigate}
              aria-current={everyoneActive ? "page" : undefined}
            >
              <MembersOutline className="size-4 flex-shrink-0" />
              <ListItemLabel>View everyone</ListItemLabel>
            </ListItemLink>
          </ListItem>
        </div>
      </Collapsible>
    </>
  );
});
