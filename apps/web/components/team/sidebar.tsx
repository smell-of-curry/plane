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
import { AddOutline, PinOutline, SearchOutline, SettingsOutline } from "@makeplane/propel/icons";
import { cn, getFileURL } from "@plane/utils";
import { filterPeople, myOpenRequests, personName, roomContextLabel, roomDisplayName, sortRooms } from "./helpers";
import type { TeamIndex, TeamRoom } from "./types";

type SidebarProps = {
  index: TeamIndex;
  activeRoomId?: string | null;
  onSelectRoom: (room: TeamRoom) => void;
  onSelectPerson: (userId: string) => void;
  onSelectProject: (projectId: string) => void;
  onOpenRequest: (roomId: string, messageId: number) => void;
  onNewGroup: () => void;
  onOpenSettings: () => void;
};

export function TeamSidebar(props: SidebarProps) {
  const {
    index,
    activeRoomId,
    onSelectRoom,
    onSelectPerson,
    onSelectProject,
    onOpenRequest,
    onNewGroup,
    onOpenSettings,
  } = props;
  const [query, setQuery] = useState("");
  const rooms = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return sortRooms(index.rooms).filter((room) => {
      if (!needle) return true;
      return (
        roomDisplayName(room, index.people, index.me).toLowerCase().includes(needle) ||
        room.preview.toLowerCase().includes(needle)
      );
    });
  }, [index, query]);
  const people = useMemo(() => filterPeople(index.people, query, index.me), [index.people, index.me, query]);
  const projects = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return index.projects.filter(
      (project) => !needle || `${project.identifier} ${project.name}`.toLowerCase().includes(needle)
    );
  }, [index.projects, query]);
  const requests = myOpenRequests(index);

  return (
    <aside className="flex h-full min-h-0 w-full flex-col overflow-hidden border-r border-subtle bg-surface-1 md:w-80">
      <div className="flex items-center justify-between gap-2 border-b border-subtle px-3 py-3">
        <h1 className="text-h5-medium text-primary">People</h1>
        <div className="flex items-center gap-1">
          <IconButton
            aria-label="New group"
            variant="ghost"
            size="sm"
            icon={<Icon icon={AddOutline} />}
            onClick={onNewGroup}
          />
          <IconButton
            aria-label="Team settings"
            variant="ghost"
            size="sm"
            icon={<Icon icon={SettingsOutline} />}
            onClick={onOpenSettings}
          />
        </div>
      </div>
      <div className="px-3 py-2">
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
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        {requests.length > 0 && (
          <section className="mb-3">
            <h2 className="px-2 py-1 text-caption-md-medium text-tertiary">Requests</h2>
            {requests.map((request) => (
              <button
                key={request.id}
                type="button"
                className="flex w-full flex-col rounded-md px-2 py-2 text-left hover:bg-layer-1-hover"
                onClick={() => onOpenRequest(request.room_id, request.message_id)}
              >
                <span className="text-body-xs-medium text-primary">
                  {request.kind} from {personName(index.people, request.author_id)}
                </span>
                <span className="truncate text-body-xs-regular text-secondary">{request.text}</span>
              </button>
            ))}
          </section>
        )}

        <section className="mb-3">
          <h2 className="px-2 py-1 text-caption-md-medium text-tertiary">Conversations</h2>
          {rooms.length === 0 && <p className="px-2 py-2 text-body-xs-regular text-tertiary">No conversations yet.</p>}
          {rooms.map((room) => {
            const name = roomDisplayName(room, index.people, index.me);
            const other =
              room.kind === "direct"
                ? index.people.find((person) => room.members.includes(person.id) && person.id !== index.me)
                : null;
            return (
              <button
                key={room.id}
                type="button"
                className={cn(
                  "flex w-full items-center gap-2 rounded-md px-2 py-2 text-left hover:bg-layer-1-hover",
                  activeRoomId === room.id && "bg-layer-1-selected"
                )}
                onClick={() => onSelectRoom(room)}
                aria-current={activeRoomId === room.id ? "page" : undefined}
              >
                <Avatar
                  alt={name}
                  fallback={name.slice(0, 1).toUpperCase()}
                  size="sm"
                  src={getFileURL(other?.avatar ?? "")}
                />
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1">
                    {room.pinned && <PinOutline className="size-3 text-tertiary" />}
                    <span className="truncate text-body-sm-medium text-primary">{name}</span>
                    {room.muted && <span className="text-caption-md-regular text-tertiary">Muted</span>}
                  </span>
                  <span className="block truncate text-body-xs-regular text-secondary">
                    {room.preview || roomContextLabel(room, index.projects)}
                  </span>
                  {room.preview && room.project_id && (
                    <span className="block truncate text-caption-md-regular text-tertiary">
                      {roomContextLabel(room, index.projects)}
                    </span>
                  )}
                </span>
                {room.unread > 0 && !room.muted && <Badge variant="brand" size="xs" label={String(room.unread)} />}
              </button>
            );
          })}
        </section>

        <section className="mb-3">
          <h2 className="px-2 py-1 text-caption-md-medium text-tertiary">Contacts</h2>
          {people.map((person) => (
            <button
              key={person.id}
              type="button"
              className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-left hover:bg-layer-1-hover"
              onClick={() => onSelectPerson(person.id)}
            >
              <Avatar
                alt={person.name}
                fallback={person.name.slice(0, 1).toUpperCase()}
                size="sm"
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
          ))}
        </section>

        <section>
          <h2 className="px-2 py-1 text-caption-md-medium text-tertiary">Projects</h2>
          {projects.map((project) => (
            <button
              key={project.id}
              type="button"
              className="flex w-full items-center justify-between rounded-md px-2 py-2 text-left hover:bg-layer-1-hover"
              onClick={() => onSelectProject(project.id)}
            >
              <span className="truncate text-body-sm-medium text-primary">{project.name}</span>
              <span className="text-caption-md-regular text-tertiary">{project.identifier}</span>
            </button>
          ))}
        </section>
      </div>
      <div className="border-t border-subtle p-3 md:hidden">
        <Button variant="secondary" size="sm" stretch="full" label="New group" onClick={onNewGroup} />
      </div>
    </aside>
  );
}
