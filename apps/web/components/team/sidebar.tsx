/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useMemo, useRef, useState } from "react";
import { Avatar } from "@makeplane/propel/components/avatar";
import { Badge } from "@makeplane/propel/components/badge";
import { Button } from "@makeplane/propel/components/button";
import { Icon } from "@makeplane/propel/components/icon";
import { IconButton } from "@makeplane/propel/components/icon-button";
import { Input, InputGroup } from "@makeplane/propel/components/input";
import { SearchOutline, SettingsOutline } from "@makeplane/propel/icons";
import { cn, getFileURL, singleWorkspaceSlug } from "@plane/utils";
import { AgentDirectory } from "./agent-work";
import { PinButton, saveSidebarHide } from "../team-nav/sidebar-controls";
import { RoomOptions } from "../team-nav/room-options";
import { hiddenSidebarRooms } from "../team-nav/helpers";
import { filterPeople, myOpenRequests, personName, roomContextLabel, roomDisplayName, sortRooms } from "./helpers";
import type { TeamIndex, TeamPerson, TeamProject, TeamRoom } from "./types";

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

type SidebarTab = "All" | "Groups" | "Agents" | "Hidden";

const sidebarHeading = "px-2 pt-3 pb-1 text-body-xs-semibold text-tertiary";
const sidebarRow = "flex min-w-0 items-center gap-1 rounded-md pr-2 hover:bg-layer-1-hover";
const sidebarOpenRow =
  "flex min-w-0 flex-1 items-center gap-3 rounded-md px-2 py-2 text-left focus-visible:ring-2 focus-visible:ring-accent-strong";

type OpenRequestRow = ReturnType<typeof myOpenRequests>[number];

function useTeamSidebarDirectory(index: TeamIndex, query: string, tab: SidebarTab) {
  const needle = query.trim().toLowerCase();
  const byId = useMemo(() => new Map(index.people.map((person) => [person.id, person] as const)), [index.people]);
  const contacts = useMemo(() => filterPeople(index.people, query, index.me), [index.people, index.me, query]);
  const hiddenFromSidebar = useMemo(() => hiddenSidebarRooms(index.sidebar), [index.sidebar]);
  const rooms = useMemo(() => {
    const matching = new Set(contacts.map((person) => person.id));
    return sortRooms(index.rooms).filter(
      (room) =>
        (room.kind === "group" ||
          room.has_messages !== false ||
          room.pinned ||
          room.unread ||
          hiddenFromSidebar.has(room.id)) &&
        (!needle ||
          roomDisplayName(room, byId, index.me).toLowerCase().includes(needle) ||
          room.preview.toLowerCase().includes(needle) ||
          (room.kind === "direct" && room.members.some((id) => matching.has(id))))
    );
  }, [index, needle, contacts, hiddenFromSidebar, byId]);
  const inChats = new Set(rooms.filter((room) => room.kind === "direct").flatMap((room) => room.members));
  const pins = new Set(index.sidebar?.pins);
  const agents = contacts.filter((person) => person.automated);
  const shownRooms = rooms.filter((room) => {
    const hidden = hiddenFromSidebar.has(room.id);
    if (tab === "Hidden") return hidden;
    if (singleWorkspaceSlug && hidden) return false;
    return tab !== "Groups" || room.kind !== "direct";
  });
  const directByPerson = new Map(
    index.rooms
      .filter((room) => room.kind === "direct")
      .map((room) => [room.members.find((id) => id !== index.me), room] as const)
  );
  const people = contacts.filter((person) => !inChats.has(person.id));
  const existingProjects = new Set(rooms.filter((room) => room.kind === "project").map((room) => room.project_id));
  const projects = needle
    ? index.projects.filter(
        (project) =>
          !existingProjects.has(project.id) && `${project.identifier} ${project.name}`.toLowerCase().includes(needle)
      )
    : [];
  const requests = myOpenRequests(index).filter(
    (row) =>
      !needle ||
      row.text.toLowerCase().includes(needle) ||
      personName(byId, row.author_id).toLowerCase().includes(needle)
  );

  return {
    agents,
    byId,
    directByPerson,
    hiddenFromSidebar,
    people,
    pins,
    projects,
    requests,
    rooms,
    shownRooms,
  };
}

type SidebarRequestButtonProps = {
  row: OpenRequestRow;
  people: ReadonlyMap<string, TeamPerson>;
  onOpenRequest: (roomId: string, messageId: number) => void;
};

function SidebarRequestButton(props: SidebarRequestButtonProps) {
  const { row, people, onOpenRequest } = props;
  return (
    <button
      type="button"
      className="flex w-full flex-col rounded-md p-2 text-left hover:bg-layer-1-hover"
      onClick={() => onOpenRequest(row.room_id, row.message_id)}
    >
      <span className="text-body-sm-medium text-primary">
        {row.kind} from {personName(people, row.author_id)}
      </span>
      <span className="w-full truncate text-body-xs-regular text-secondary">{row.text}</span>
    </button>
  );
}

type SidebarConversationRowProps = {
  workspaceSlug: string;
  room: TeamRoom;
  byId: ReadonlyMap<string, TeamPerson>;
  index: TeamIndex;
  hiddenFromSidebar: Set<string>;
  onSelectRoom: (room: TeamRoom) => void;
};

function SidebarConversationRow(props: SidebarConversationRowProps) {
  const { workspaceSlug, room, index, byId, hiddenFromSidebar, onSelectRoom } = props;
  const name = roomDisplayName(room, byId, index.me);
  const sidebarHidden = hiddenFromSidebar.has(room.id);
  const rowRef = useRef<HTMLDivElement>(null);
  const faces =
    singleWorkspaceSlug && room.kind !== "direct"
      ? room.members
          .filter((id) => id !== index.me)
          .map((id) => byId.get(id))
          .filter((p): p is TeamPerson => !!p)
          .slice(0, 2)
      : [];
  const other = room.kind === "direct" ? byId.get(room.members.find((id) => id !== index.me) ?? "") : null;

  return (
    <div className={sidebarRow} ref={rowRef}>
      <button type="button" className={sidebarOpenRow} onClick={() => onSelectRoom(room)}>
        {faces.length === 2 ? (
          <span className="relative size-8 shrink-0" aria-hidden>
            {faces.map((face, i) => (
              <span
                key={face.id}
                className={cn("absolute rounded-full ring-2 ring-surface-1", i ? "right-0 bottom-0" : "top-0 left-0")}
              >
                <Avatar
                  size="sm"
                  alt=""
                  fallback={face.name.slice(0, 1).toUpperCase()}
                  src={getFileURL(face.avatar ?? "")}
                />
              </span>
            ))}
          </span>
        ) : (
          <Avatar alt="" fallback={name.slice(0, 1).toUpperCase()} size="md" src={getFileURL(other?.avatar ?? "")} />
        )}
        <span className="min-w-0 flex-1">
          <span className="block truncate text-body-sm-medium text-primary">
            {name}
            {room.muted ? " · Muted" : ""}
            {sidebarHidden && !singleWorkspaceSlug ? " · Hidden from sidebar" : ""}
          </span>
          <span className="block truncate text-body-xs-regular text-secondary">
            {room.preview || roomContextLabel(room, index.projects)}
          </span>
        </span>
        {room.unread > 0 && !room.muted && <Badge variant="brand" size="xs" label={String(room.unread)} />}
      </button>
      {sidebarHidden && room.kind !== "direct" ? (
        <Button
          variant="secondary"
          size="sm"
          stretch="auto"
          label={singleWorkspaceSlug ? "Show" : "Show in sidebar"}
          aria-label={singleWorkspaceSlug ? `Show ${name} in conversations` : `Show ${name} in sidebar`}
          onClick={() => void saveSidebarHide(workspaceSlug, room.id, false)}
        />
      ) : (
        <>
          {singleWorkspaceSlug && room.kind !== "direct" && (
            <RoomOptions slug={workspaceSlug} name={name} room={room} parentRef={rowRef} directory />
          )}
          <PinButton slug={workspaceSlug} roomId={room.id} name={name} pinned={room.pinned} />
        </>
      )}
    </div>
  );
}

type SidebarContactRowProps = {
  workspaceSlug: string;
  person: TeamPerson;
  existing: TeamRoom | undefined;
  pinned: boolean;
  onSelectPerson: (userId: string) => void;
};

function SidebarContactRow(props: SidebarContactRowProps) {
  const { workspaceSlug, person, existing, pinned, onSelectPerson } = props;
  return (
    <div className={sidebarRow}>
      <button type="button" className={sidebarOpenRow} onClick={() => onSelectPerson(person.id)}>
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
        pinned={existing?.pinned ?? pinned}
      />
    </div>
  );
}

type SidebarProjectRowProps = {
  project: TeamProject;
  onSelectProject: (projectId: string) => void;
};

function SidebarProjectRow(props: SidebarProjectRowProps) {
  const { project, onSelectProject } = props;
  return (
    <button
      type="button"
      className="flex w-full items-center justify-between rounded-md p-2 text-left hover:bg-layer-1-hover"
      onClick={() => onSelectProject(project.id)}
    >
      <span className="truncate text-body-sm-medium text-primary">{project.name}</span>
      <span className="text-caption-md-regular text-tertiary">{project.identifier}</span>
    </button>
  );
}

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
  const [tab, setTab] = useState<SidebarTab>("All");
  const directory = useTeamSidebarDirectory(index, query, tab);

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
      <div className="mt-3 flex flex-wrap gap-1 border-b border-subtle pb-2" role="group" aria-label="Directory filter">
        {(singleWorkspaceSlug
          ? (["All", "Groups", "Agents", "Hidden"] as const)
          : (["All", "Agents", "Hidden"] as const)
        ).map((label) => (
          <button
            type="button"
            key={label}
            className={cn(
              "rounded-md px-3 py-1.5 text-body-sm-medium hover:bg-layer-1-hover",
              tab === label ? "bg-layer-1-selected text-primary" : "text-secondary"
            )}
            aria-pressed={tab === label}
            onClick={() => setTab(label)}
          >
            {label}
          </button>
        ))}
      </div>
      <div key={tab} className="mt-2 min-h-0 flex-1 overflow-y-auto px-0.5 pb-5">
        {tab === "Agents" && (
          <AgentDirectory slug={workspaceSlug} agents={directory.agents} onMessage={onSelectPerson} />
        )}
        {tab === "Groups" && !directory.shownRooms.length && (
          <p className="py-10 text-center text-body-sm-regular text-tertiary">No matching group conversations.</p>
        )}
        {tab === "Hidden" && !directory.shownRooms.length && (
          <p className="py-10 text-center text-body-sm-regular text-tertiary">No hidden groups found.</p>
        )}
        {tab === "All" && directory.requests.length > 0 && (
          <section>
            <h2 className={sidebarHeading}>Requests</h2>
            {directory.requests.map((row) => (
              <SidebarRequestButton key={row.id} row={row} people={directory.byId} onOpenRequest={onOpenRequest} />
            ))}
          </section>
        )}
        {tab !== "Agents" && directory.shownRooms.length > 0 && (
          <section>
            <h2 className={sidebarHeading}>
              {tab === "Hidden"
                ? singleWorkspaceSlug
                  ? "Hidden conversations"
                  : "Hidden from your sidebar"
                : "Conversations"}
            </h2>
            {directory.shownRooms.map((room) => (
              <SidebarConversationRow
                key={room.id}
                workspaceSlug={workspaceSlug}
                room={room}
                index={index}
                byId={directory.byId}
                hiddenFromSidebar={directory.hiddenFromSidebar}
                onSelectRoom={onSelectRoom}
              />
            ))}
          </section>
        )}
        {tab === "All" && directory.people.length > 0 && (
          <section>
            <h2 className={sidebarHeading}>Contacts</h2>
            {directory.people.map((person) => (
              <SidebarContactRow
                key={person.id}
                workspaceSlug={workspaceSlug}
                person={person}
                existing={directory.directByPerson.get(person.id)}
                pinned={directory.pins.has(person.id)}
                onSelectPerson={onSelectPerson}
              />
            ))}
          </section>
        )}
        {tab === "All" && directory.projects.length > 0 && (
          <section>
            <h2 className={sidebarHeading}>Start a project discussion</h2>
            {directory.projects.map((project) => (
              <SidebarProjectRow key={project.id} project={project} onSelectProject={onSelectProject} />
            ))}
          </section>
        )}
        {tab === "All" &&
          !directory.people.length &&
          !directory.projects.length &&
          !directory.shownRooms.length &&
          !directory.requests.length && (
            <p className="py-10 text-center text-body-sm-regular text-tertiary">No people or conversations found.</p>
          )}
      </div>
    </aside>
  );
}
