/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useMemo, useState } from "react";
import { Avatar } from "@makeplane/propel/components/avatar";
import { Badge } from "@makeplane/propel/components/badge";
import { Button } from "@makeplane/propel/components/button";
import { Icon } from "@makeplane/propel/components/icon";
import { IconButton } from "@makeplane/propel/components/icon-button";
import { Input, InputGroup } from "@makeplane/propel/components/input";
import { SearchOutline, SettingsOutline } from "@makeplane/propel/icons";
import { getFileURL } from "@plane/utils";
import { PinButton } from "../team-nav/sidebar-controls";
import { filterPeople, myOpenRequests, personName, roomContextLabel, roomDisplayName, sortRooms } from "./helpers";
import type { TeamIndex, TeamRoom } from "./types";

type SidebarProps = {
  workspaceSlug: string;
  index: TeamIndex;
  onSelectRoom: (room: TeamRoom) => void;
  onSelectPerson: (userId: string) => void;
  onSelectProject: (projectId: string) => void;
  onOpenRequest: (roomId: string, messageId: number) => void;
  onNewGroup: () => void;
  onOpenSettings: () => void;
};

// A standalone directory. The room route replaces this surface, including at desktop widths.
export function TeamSidebar(props: SidebarProps) {
  const {
    workspaceSlug,
    index,
    onSelectRoom,
    onSelectPerson,
    onSelectProject,
    onOpenRequest,
    onNewGroup,
    onOpenSettings,
  } = props;
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const contacts = useMemo(() => filterPeople(index.people, query, index.me), [index.people, index.me, query]);
  const rooms = useMemo(() => {
    const matching = new Set(contacts.map((person) => person.id));
    return sortRooms(index.rooms).filter(
      (room) =>
        (room.kind === "group" || room.has_messages !== false || room.pinned || room.unread) &&
        (!needle ||
          roomDisplayName(room, index.people, index.me).toLowerCase().includes(needle) ||
          room.preview.toLowerCase().includes(needle) ||
          (room.kind === "direct" && room.members.some((id) => matching.has(id))))
    );
  }, [index, needle, contacts]);
  const inChats = new Set(rooms.filter((room) => room.kind === "direct").flatMap((room) => room.members));
  const pins = new Set(index.sidebar?.pins);
  const directByPerson = new Map(
    index.rooms
      .filter((room) => room.kind === "direct")
      .map((room) => [room.members.find((id) => id !== index.me), room] as const)
  );
  const people = contacts.filter((person) => !inChats.has(person.id));
  const projects = needle
    ? index.projects.filter(
        (project) =>
          !rooms.some((room) => room.kind === "project" && room.project_id === project.id) &&
          `${project.identifier} ${project.name}`.toLowerCase().includes(needle)
      )
    : [];
  const requests = myOpenRequests(index).filter(
    (row) =>
      !needle ||
      row.text.toLowerCase().includes(needle) ||
      personName(index.people, row.author_id).toLowerCase().includes(needle)
  );
  const heading = "px-2 pt-3 pb-1 text-body-xs-semibold text-tertiary";
  const rowStyle = "flex min-w-0 items-center gap-1 rounded-md pr-2 hover:bg-layer-1-hover";
  const openStyle =
    "flex min-w-0 flex-1 items-center gap-3 rounded-md px-2 py-2 text-left focus-visible:ring-2 focus-visible:ring-accent-strong";

  return (
    <aside
      aria-label="People and groups"
      className="mx-auto flex h-full min-h-0 w-full max-w-3xl flex-col overflow-hidden bg-surface-1 px-3 sm:px-6"
    >
      <div className="flex items-center justify-between gap-2 pt-4 pb-3 sm:pt-6">
        <h1 className="text-h5-medium text-primary">People and groups</h1>
        <div className="flex items-center gap-1">
          <Button variant="secondary" size="sm" stretch="auto" label="New group" onClick={onNewGroup} />
          <IconButton
            aria-label="Team settings"
            variant="ghost"
            size="md"
            icon={<Icon icon={SettingsOutline} />}
            onClick={onOpenSettings}
          />
        </div>
      </div>
      <InputGroup size="lg">
        <SearchOutline className="text-secondary" width={14} height={14} />
        <Input
          size="lg"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Search people and rooms"
          aria-label="Search people and rooms"
        />
      </InputGroup>
      <div className="mt-2 min-h-0 flex-1 overflow-y-auto px-0.5 pb-5">
        {requests.length > 0 && (
          <section>
            <h2 className={heading}>Requests</h2>
            {requests.map((row) => (
              <button
                key={row.id}
                type="button"
                className="flex w-full flex-col rounded-md p-2 text-left hover:bg-layer-1-hover"
                onClick={() => onOpenRequest(row.room_id, row.message_id)}
              >
                <span className="text-body-sm-medium text-primary">
                  {row.kind} from {personName(index.people, row.author_id)}
                </span>
                <span className="w-full truncate text-body-xs-regular text-secondary">{row.text}</span>
              </button>
            ))}
          </section>
        )}
        {rooms.length > 0 && (
          <section>
            <h2 className={heading}>Conversations</h2>
            {rooms.map((room) => {
              const name = roomDisplayName(room, index.people, index.me);
              const other =
                room.kind === "direct"
                  ? index.people.find((person) => person.id !== index.me && room.members.includes(person.id))
                  : null;
              return (
                <div key={room.id} className={rowStyle}>
                  <button type="button" className={openStyle} onClick={() => onSelectRoom(room)}>
                    <Avatar
                      alt=""
                      fallback={name.slice(0, 1).toUpperCase()}
                      size="md"
                      src={getFileURL(other?.avatar ?? "")}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-body-sm-medium text-primary">
                        {name}
                        {room.muted ? " · Muted" : ""}
                      </span>
                      <span className="block truncate text-body-xs-regular text-secondary">
                        {room.preview || roomContextLabel(room, index.projects)}
                      </span>
                    </span>
                    {room.unread > 0 && !room.muted && <Badge variant="brand" size="xs" label={String(room.unread)} />}
                  </button>
                  <PinButton slug={workspaceSlug} roomId={room.id} name={name} pinned={room.pinned} />
                </div>
              );
            })}
          </section>
        )}
        {people.length > 0 && (
          <section>
            <h2 className={heading}>Contacts</h2>
            {people.map((person) => {
              const existing = directByPerson.get(person.id);
              return (
                <div key={person.id} className={rowStyle}>
                  <button type="button" className={openStyle} onClick={() => onSelectPerson(person.id)}>
                    <Avatar
                      alt=""
                      fallback={person.name.slice(0, 1).toUpperCase()}
                      size="md"
                      src={getFileURL(person.avatar ?? "")}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-body-sm-medium text-primary">
                        {person.name}
                        {person.paused ? " · paused" : ""}
                      </span>
                      <span className="block truncate text-body-xs-regular text-secondary">
                        {person.role || person.availability || person.team || "Member"}
                      </span>
                    </span>
                  </button>
                  <PinButton
                    slug={workspaceSlug}
                    roomId={existing?.id}
                    personId={person.id}
                    name={person.name}
                    pinned={existing?.pinned ?? pins.has(person.id)}
                  />
                </div>
              );
            })}
          </section>
        )}
        {projects.length > 0 && (
          <section>
            <h2 className={heading}>Start a project discussion</h2>
            {projects.map((project) => (
              <button
                key={project.id}
                type="button"
                className="flex w-full items-center justify-between rounded-md p-2 text-left hover:bg-layer-1-hover"
                onClick={() => onSelectProject(project.id)}
              >
                <span className="truncate text-body-sm-medium text-primary">{project.name}</span>
                <span className="text-caption-md-regular text-tertiary">{project.identifier}</span>
              </button>
            ))}
          </section>
        )}
        {!people.length && !projects.length && !rooms.length && !requests.length && (
          <p className="py-10 text-center text-body-sm-regular text-tertiary">No people or conversations found.</p>
        )}
      </div>
    </aside>
  );
}
