/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useEffect, useState } from "react";
import Link from "next/link";
import { Avatar } from "@makeplane/propel/components/avatar";
import { Badge } from "@makeplane/propel/components/badge";
import { Button } from "@makeplane/propel/components/button";
import { Input } from "@makeplane/propel/components/input";
import { Switch } from "@makeplane/propel/components/switch";
import { setToast } from "@plane/blocks/toast";
import { calculateTimeAgo, cn, getFileURL } from "@plane/utils";
import { AgentWork } from "./agent-work";
import { AgentActivity } from "./activity";
import { teamClient } from "./client";
import { errorDetail, itemPath, preferencesAreValid } from "./helpers";
import { refreshTeamIndex, useTeamProfile, useTeamRefresh } from "./hooks";
import { TeamProfileEditor, profileFields } from "./profile-editor";
import type { TeamIndex, TeamPreferences } from "./types";

type ProfileProps = {
  workspaceSlug: string;
  index: TeamIndex;
  userId: string;
  onMessage: (userId: string) => void;
  currentPeer?: boolean;
  mountActions?: (host: HTMLDivElement | null) => void;
  onClose?: () => void;
};

const backupName = (people: TeamIndex["people"], backupId: string) =>
  people.find((entry) => entry.id === backupId)?.name || backupId || "—";

export function TeamProfilePanel(props: ProfileProps) {
  const { workspaceSlug, index, userId, onMessage, onClose } = props;
  const { data, error, mutate } = useTeamProfile(workspaceSlug, userId);
  useTeamRefresh(workspaceSlug, null, userId);
  const person = data?.person;
  const current = index.people.find((entry) => entry.id === userId);
  const mine = userId === index.me;
  if (error) {
    return (
      <div className="p-4 text-secondary" role="alert">
        {errorDetail(error, "Could not load this profile.")}
        {onClose && (
          <div className="mt-3">
            <Button variant="secondary" size="sm" stretch="auto" label="Close" onClick={onClose} />
          </div>
        )}
      </div>
    );
  }

  if (!person || person.id !== userId) {
    return <div className="p-4 text-secondary">Loading profile…</div>;
  }

  const togglePause = async () => {
    try {
      await teamClient.updateAgent(workspaceSlug, person.id, { paused: !person.paused });
      await mutate();
      void refreshTeamIndex(workspaceSlug);
    } catch (pauseError) {
      setToast({ type: "error", title: "Could not update agent", message: errorDetail(pauseError) });
    }
  };

  return (
    <div
      className={cn("flex min-w-0 flex-col wrap-anywhere", !mine && "h-full min-h-0 overflow-y-auto bg-surface-1 p-4")}
    >
      <div className="mb-4 flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <Avatar
            alt={person.name}
            fallback={person.name.slice(0, 1).toUpperCase()}
            size="lg"
            src={getFileURL(person.avatar ?? "")}
          />
          <div className="min-w-0">
            <h2 className="truncate text-h5-medium text-primary" title={person.name}>
              {person.name}
            </h2>
            <p className="text-body-xs-regular text-secondary">
              {person.automated ? "Automated teammate" : "Member"}
              {person.paused ? " · paused" : ""}
            </p>
          </div>
        </div>
        {onClose && <Button variant="secondary" size="sm" stretch="auto" label="Close" onClick={onClose} />}
      </div>

      {props.mountActions && (
        <div
          ref={props.mountActions}
          className="mb-4 border-b border-subtle pb-3"
          role="group"
          aria-label="Conversation actions"
        />
      )}
      {!mine && !props.currentPeer && (
        <div className="mb-4">
          <Button variant="primary" size="sm" stretch="auto" label="Message" onClick={() => onMessage(person.id)} />
        </div>
      )}

      {person.automated && (
        <>
          <AgentWork slug={workspaceSlug} person={current ?? person} index={index} />
          <AgentActivity workspaceSlug={workspaceSlug} userId={person.id} admin={index.admin} />
        </>
      )}
      {mine ? (
        <TeamProfileEditor key={person.id} slug={workspaceSlug} person={person} people={index.people} />
      ) : (
        <dl className="mb-6 grid grid-cols-1 gap-2">
          {profileFields
            .filter((field) => person[field.key])
            .map((field) => (
              <div key={field.key}>
                <dt className="text-caption-md-medium text-tertiary">{field.label}</dt>
                <dd className="text-body-sm-regular text-primary">{person[field.key] || "—"}</dd>
              </div>
            ))}
          {person.backup && (
            <div>
              <dt className="text-caption-md-medium text-tertiary">Backup</dt>
              <dd className="text-body-sm-regular text-primary">{backupName(index.people, person.backup)}</dd>
            </div>
          )}
          {Boolean(person.devices?.length) && (
            <div>
              <dt className="text-caption-md-medium text-tertiary">QA testing platforms</dt>
              <dd className="text-body-sm-regular text-primary">{person.devices?.join(", ")}</dd>
            </div>
          )}
        </dl>
      )}

      {person.automated && (
        <dl className="mb-5 space-y-2 text-body-sm-regular text-primary">
          <div>
            <dt className="text-caption-md-medium text-tertiary">Responsible owner</dt>
            <dd>
              {index.people.find((entry) => entry.id === person.owner)?.name || "Contact a workspace administrator"}
            </dd>
          </div>
          <div>
            <dt className="text-caption-md-medium text-tertiary">Allowed actions</dt>
            <dd>{person.permissions.split(",").filter(Boolean).join(", ") || "No actions granted"}</dd>
          </div>
          <div>
            <dt className="text-caption-md-medium text-tertiary">Shared projects</dt>
            <dd>
              {index.projects
                .filter((p) => person.projects.includes(p.id))
                .map((p) => p.name)
                .join(", ")}
            </dd>
          </div>
        </dl>
      )}

      {index.admin && person.automated && (
        <div className="mb-6 flex flex-col gap-3 rounded-md border border-subtle p-3">
          <div className="flex items-center justify-between">
            <div>
              <p className="text-body-sm-medium text-primary">Agent status</p>
              <p className="text-body-xs-regular text-secondary">{person.paused ? "Paused" : "Active"}</p>
            </div>
            <Button
              variant="secondary"
              size="sm"
              stretch="auto"
              label={person.paused ? "Resume" : "Pause"}
              onClick={() => void togglePause()}
            />
          </div>
          <AgentPermissions
            workspaceSlug={workspaceSlug}
            userId={person.id}
            permissions={person.permissions}
            onSaved={() => {
              void mutate();
              void refreshTeamIndex(workspaceSlug);
            }}
          />
        </div>
      )}

      {!person.automated && !mine && (
        <>
          <AgentWork slug={workspaceSlug} person={current ?? person} index={index} />
          {data.work.length > (current?.work?.length ?? 0) && (
            <details className="mb-6">
              <summary className="cursor-pointer text-body-xs-medium text-secondary">
                All assigned work · {data.work.length}
              </summary>
              <ul className="mt-1 flex flex-col gap-1">
                {data.work.map((item) => (
                  <li key={item.id}>
                    <Link
                      href={itemPath(workspaceSlug, item.identifier)}
                      className="text-body-sm-regular text-accent-primary"
                    >
                      {item.identifier} {item.name}
                    </Link>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </>
      )}

      {!mine && (
        <section>
          <h3 className="mb-2 text-body-sm-medium text-primary">Activity</h3>
          {data.activity.length === 0 && <p className="text-body-xs-regular text-tertiary">No recent activity.</p>}
          <ul className="flex flex-col gap-2">
            {data.activity.map((post) => (
              <li key={post.id} className="rounded-md border border-subtle p-2">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant="neutral" size="sm" label={post.kind} />
                  <span className="text-caption-md-regular text-tertiary">{calculateTimeAgo(post.created_at)}</span>
                </div>
                <p className="mt-1 text-body-xs-regular text-primary">{post.text}</p>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

type SettingsProps = {
  workspaceSlug: string;
  index: TeamIndex;
  onClose: () => void;
};

export function TeamSettingsPanel(props: SettingsProps) {
  const { workspaceSlug, index, onClose } = props;
  const me = index.people.find((person) => person.id === index.me);
  const [preferences, setPreferences] = useState<TeamPreferences>(index.preferences);
  const [permission, setPermission] = useState(() =>
    typeof Notification === "undefined" ? null : Notification.permission
  );
  const enableDesktop = async () => {
    try {
      setPermission(await Notification.requestPermission());
    } catch {
      setToast({ type: "error", title: "Browser notifications unavailable", message: "Check your site settings." });
    }
  };
  const [saving, setSaving] = useState(false);

  const save = async () => {
    if (!preferencesAreValid(preferences)) {
      setToast({ type: "error", title: "Invalid quiet hours", message: "Use HH:MM or leave quiet hours empty." });
      return;
    }
    setSaving(true);
    try {
      await teamClient.updatePreferences(workspaceSlug, preferences);
      void refreshTeamIndex(workspaceSlug);
      setToast({ type: "success", title: "Settings saved", message: "Notification preferences updated." });
    } catch (error) {
      setToast({ type: "error", title: "Could not save settings", message: errorDetail(error) });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex h-full flex-col overflow-y-auto bg-surface-1 p-4">
      <div className="mb-4 flex items-center justify-between">
        <h2 className="text-h5-medium text-primary">Your settings</h2>
        <Button variant="secondary" size="sm" stretch="auto" label="Close" onClick={onClose} />
      </div>
      <form
        className="mt-4 flex flex-col gap-3 border-t border-subtle pt-4"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        {(
          [
            ["email", "Email"],
            ["push", "Push"],
            ["digest", "Digest"],
          ] as const
        ).map(([key, label]) => (
          <label key={key} className="flex items-center justify-between text-body-sm-regular text-primary">
            {label}
            <Switch
              size="sm"
              checked={preferences[key]}
              onCheckedChange={(checked) => setPreferences({ ...preferences, [key]: checked })}
              aria-label={label}
            />
          </label>
        ))}
        {permission && preferences.push && (
          <div className="space-y-2 text-body-xs-regular text-secondary">
            <p>
              {permission === "granted"
                ? "Browser alerts are on while Plane is open in another tab."
                : permission === "denied"
                  ? "Allow notifications in browser settings to see alerts outside Plane."
                  : "Allow browser alerts while this tab is in the background. Message text stays private."}
            </p>
            {permission === "default" && (
              <Button
                variant="secondary"
                size="sm"
                stretch="auto"
                type="button"
                label="Enable browser alerts"
                onClick={() => void enableDesktop()}
              />
            )}
          </div>
        )}
        <label htmlFor="team-quiet-start" className="flex flex-col gap-1 text-body-xs-medium text-secondary">
          Quiet start · {me?.timezone || "UTC"}
          <Input
            size="lg"
            id="team-quiet-start"
            value={preferences.quiet_start}
            onChange={(event) => setPreferences({ ...preferences, quiet_start: event.target.value })}
            placeholder="HH:MM"
            aria-label="Quiet start"
          />
        </label>
        <label htmlFor="team-quiet-end" className="flex flex-col gap-1 text-body-xs-medium text-secondary">
          Quiet end
          <Input
            size="lg"
            id="team-quiet-end"
            value={preferences.quiet_end}
            onChange={(event) => setPreferences({ ...preferences, quiet_end: event.target.value })}
            placeholder="HH:MM"
            aria-label="Quiet end"
          />
        </label>
        <Button
          variant="primary"
          size="sm"
          stretch="auto"
          type="submit"
          label={saving ? "Saving" : "Save settings"}
          loading={saving}
        />
      </form>
      {me && (
        <details className="mt-5 border-t border-subtle pt-4">
          <summary className="mb-3 cursor-pointer text-body-sm-medium text-primary">Edit your profile</summary>
          <TeamProfilePanel workspaceSlug={workspaceSlug} index={index} userId={me.id} onMessage={() => undefined} />
        </details>
      )}
    </div>
  );
}

function AgentPermissions(props: { workspaceSlug: string; userId: string; permissions: string; onSaved: () => void }) {
  const { workspaceSlug, userId, permissions, onSaved } = props;
  const [value, setValue] = useState(permissions);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setValue(permissions);
  }, [permissions]);

  const save = async () => {
    setSaving(true);
    try {
      await teamClient.updateAgent(workspaceSlug, userId, {
        permissions: value
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean),
      });
      onSaved();
    } catch (error) {
      setToast({ type: "error", title: "Could not update permissions", message: errorDetail(error) });
    } finally {
      setSaving(false);
    }
  };

  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <label htmlFor="team-agent-permissions" className="flex flex-col gap-1 text-body-xs-medium text-secondary">
        Permissions
        <Input
          size="lg"
          value={value}
          onChange={(event) => setValue(event.target.value)}
          id="team-agent-permissions"
          placeholder="comma-separated permissions"
          aria-label="Agent permissions"
        />
      </label>
      <Button
        variant="secondary"
        size="sm"
        stretch="auto"
        type="submit"
        label={saving ? "Saving" : "Save permissions"}
        loading={saving}
      />
    </form>
  );
}
