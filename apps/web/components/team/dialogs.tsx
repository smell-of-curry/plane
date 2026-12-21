/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useEffect, useMemo, useState } from "react";
import { v4 as uuidv4 } from "uuid";
import { Button } from "@makeplane/propel/components/button";
import { CheckboxField } from "@makeplane/propel/components/checkbox-field";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogHeader,
  DialogHeading,
  DialogMain,
  DialogTitle,
} from "@makeplane/propel/components/dialog";
import { Input, InputGroup } from "@makeplane/propel/components/input";
import { TextAreaField } from "@makeplane/propel/components/text-area-field";
import { setToast } from "@plane/blocks/toast";
import { teamClient } from "./client";
import { defaultShareProjectId, errorDetail, filterPeople, reviewedShareSummary, shareExcerptText } from "./helpers";
import type { TeamIndex, TeamPerson, TeamProject, TeamRoom } from "./types";

type GroupDialogProps = {
  open: boolean;
  workspaceSlug: string;
  index: TeamIndex;
  room?: TeamRoom | null;
  onClose: () => void;
  onSaved: (room: TeamRoom) => void;
};

export function TeamGroupDialog(props: GroupDialogProps) {
  const { open, workspaceSlug, index, room, onClose, onSaved } = props;
  const [name, setName] = useState(room?.name ?? "");
  const [query, setQuery] = useState("");
  const [members, setMembers] = useState<string[]>(room?.members.filter((id) => id !== index.me) ?? []);
  const [saving, setSaving] = useState(false);
  const projectId = room?.project_id;
  const people = useMemo(() => {
    const eligible = projectId ? index.people.filter((p) => p.projects.includes(projectId)) : index.people;
    return filterPeople(eligible, query, index.me);
  }, [index.people, index.me, query, projectId]);

  useEffect(() => {
    if (!open) return;
    setName(room?.name ?? "");
    setQuery("");
    setMembers(room?.members.filter((id) => id !== index.me) ?? []);
  }, [open, room, index.me]);

  const toggle = (id: string) => {
    setMembers((current) => (current.includes(id) ? current.filter((item) => item !== id) : [...current, id]));
  };

  const save = async () => {
    if (!name.trim() || members.length === 0) return;
    setSaving(true);
    try {
      const next = room
        ? await teamClient.updateRoom(workspaceSlug, room.id, { name: name.trim(), members: [index.me, ...members] })
        : await teamClient.createRoom(workspaceSlug, {
            kind: "group",
            name: name.trim(),
            members: [index.me, ...members],
          });
      onSaved(next);
      onClose();
    } catch (error) {
      setToast({ type: "error", title: "Could not save group", message: errorDetail(error) });
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent size="md" aria-label={room ? "Manage group" : "New group"}>
        <DialogMain>
          <DialogHeader>
            <DialogHeading>
              <DialogTitle>{room ? "Manage group" : "New group"}</DialogTitle>
            </DialogHeading>
          </DialogHeader>
          <DialogBody>
            <div className="flex flex-col gap-3">
              {room && (
                <p className="text-body-sm-regular text-secondary">
                  New members can read this group’s history.
                  {room.purpose === "qa" && " Adding a tester also lets them claim and report checks for this project."}
                </p>
              )}
              <Input
                size="lg"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="Group name"
                aria-label="Group name"
              />
              <InputGroup size="lg">
                <Input
                  size="lg"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="Search people"
                  aria-label="Search people"
                />
              </InputGroup>
              <div className="max-h-64 overflow-y-auto">
                {people.map((person) => (
                  <CheckboxField
                    size="md"
                    key={person.id}
                    name={person.id}
                    label={personLabel(person)}
                    checked={members.includes(person.id)}
                    onCheckedChange={() => toggle(person.id)}
                  />
                ))}
              </div>
              <div className="flex justify-end gap-2">
                <Button variant="secondary" size="sm" stretch="auto" label="Cancel" onClick={onClose} />
                <Button
                  variant="primary"
                  size="sm"
                  stretch="auto"
                  label={saving ? "Saving" : room ? "Save" : "Create"}
                  loading={saving}
                  disabled={!name.trim() || members.length === 0}
                  onClick={() => void save()}
                />
              </div>
            </div>
          </DialogBody>
        </DialogMain>
      </DialogContent>
    </Dialog>
  );
}

type ShareDialogProps = {
  open: boolean;
  workspaceSlug: string;
  roomId: string;
  messageId: number;
  excerpt: string;
  projects: TeamProject[];
  defaultProjectId?: string | null;
  onClose: () => void;
  onShared: () => void;
};

export function TeamShareDialog(props: ShareDialogProps) {
  const { open, workspaceSlug, roomId, messageId, excerpt, projects, defaultProjectId, onClose, onShared } = props;
  const [mode, setMode] = useState<"issue" | "project">("issue");
  const [projectId, setProjectId] = useState(defaultShareProjectId(projects, defaultProjectId));
  const [title, setTitle] = useState("");
  const [summary, setSummary] = useState(shareExcerptText(excerpt));
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setMode("issue");
    setProjectId(defaultShareProjectId(projects, defaultProjectId));
    setTitle("");
    setSummary(shareExcerptText(excerpt));
  }, [open, excerpt, defaultProjectId, projects]);

  const share = async () => {
    const reviewed = reviewedShareSummary(summary, workspaceSlug, roomId);
    if (!projectId || !reviewed) {
      if (shareExcerptText(summary) && !reviewed) {
        setToast({
          type: "error",
          title: "Could not share",
          message: "Remove private conversation links from the reviewed summary.",
        });
      }
      return;
    }
    setSaving(true);
    try {
      if (mode === "issue") {
        if (!title.trim()) return;
        await teamClient.actOnMessage(workspaceSlug, messageId, {
          title: title.trim(),
          project_id: projectId,
          summary: reviewed,
        });
      } else {
        const room = await teamClient.createRoom(workspaceSlug, { kind: "project", project_id: projectId });
        await teamClient.sendMessage(workspaceSlug, room.id, {
          text: reviewed,
          client_id: uuidv4(),
        });
      }
      onShared();
      onClose();
    } catch (error) {
      setToast({ type: "error", title: "Could not share", message: errorDetail(error) });
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent size="md" aria-label="Share excerpt">
        <DialogMain>
          <DialogHeader>
            <DialogHeading>
              <DialogTitle>Share reviewed excerpt</DialogTitle>
            </DialogHeading>
          </DialogHeader>
          <DialogBody>
            <div className="flex flex-col gap-3">
              <p className="text-body-xs-regular text-secondary">
                Only the summary you enter is shared. Private room links stay out.
              </p>
              <div className="flex gap-2">
                <Button
                  variant={mode === "issue" ? "primary" : "secondary"}
                  size="sm"
                  stretch="auto"
                  label="New work item"
                  onClick={() => setMode("issue")}
                />
                <Button
                  variant={mode === "project" ? "primary" : "secondary"}
                  size="sm"
                  stretch="auto"
                  label="Project conversation"
                  onClick={() => setMode("project")}
                />
              </div>
              <label className="text-body-xs-medium text-secondary" htmlFor="team-share-project">
                Project
              </label>
              <select
                id="team-share-project"
                className="rounded-md border border-subtle bg-layer-1 px-3 py-2 text-primary"
                value={projectId}
                onChange={(event) => setProjectId(event.target.value)}
              >
                {projects.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.identifier} {project.name}
                  </option>
                ))}
              </select>
              {mode === "issue" && (
                <Input
                  size="lg"
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                  placeholder="Work item title"
                  aria-label="Work item title"
                />
              )}
              <TextAreaField
                size="lg"
                autoResize
                maxRows={8}
                value={summary}
                onChange={(event) => setSummary(event.target.value)}
                label="Reviewed summary"
                placeholder="Write the excerpt to share"
              />
              <div className="flex justify-end gap-2">
                <Button variant="secondary" size="sm" stretch="auto" label="Cancel" onClick={onClose} />
                <Button
                  variant="primary"
                  size="sm"
                  stretch="auto"
                  label={saving ? "Sharing" : "Share"}
                  loading={saving}
                  disabled={
                    !projectId ||
                    !reviewedShareSummary(summary, workspaceSlug, roomId) ||
                    (mode === "issue" && !title.trim())
                  }
                  onClick={() => void share()}
                />
              </div>
            </div>
          </DialogBody>
        </DialogMain>
      </DialogContent>
    </Dialog>
  );
}

export function personLabel(person: TeamPerson) {
  return person.name;
}
