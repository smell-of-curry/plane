/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useState } from "react";
import { Button } from "@makeplane/propel/components/button";
import { setToast } from "@plane/blocks/toast";
import { cn } from "@plane/utils";
import { teamClient } from "./client";
import { errorDetail } from "./helpers";
import { refreshTeamIndex, refreshTeamProfile } from "./hooks";
import type { TeamPerson, TeamProfileFields } from "./types";

const devices = ["PC", "Mobile", "Xbox", "PlayStation", "Nintendo Switch"] as const;

export const profileFields = [
  { key: "role", label: "Team role", limit: 100 },
  { key: "team", label: "Team", limit: 100 },
  { key: "skills", label: "Skills", limit: 2000 },
  { key: "focus", label: "Focus", limit: 2000 },
  { key: "availability", label: "Availability", limit: 120 },
  { key: "timezone", label: "Timezone", limit: 64 },
] as const;

type Props = {
  slug: string;
  person: TeamPerson;
  people: TeamPerson[];
  wide?: boolean;
  canManage?: boolean;
  onSelfSaved?: (saved: TeamPerson) => Promise<unknown>;
};
const control =
  "w-full min-w-0 rounded-md border border-strong bg-surface-1 px-3 py-2 text-body-sm-regular text-primary focus:border-accent-strong";
const label = "flex min-w-0 flex-col gap-1 text-body-xs-medium text-secondary";

export function TeamProfileEditor({ slug, person, people, wide = false, canManage = false }: Props) {
  // A live team refresh should not overwrite a draft or write stale, untouched fields back.
  const [draft, setDraft] = useState<Partial<TeamProfileFields>>({});
  const [saving, setSaving] = useState(false);
  const selected = draft.devices ?? person.devices ?? [];
  const save = async () => {
    if (saving || !Object.keys(draft).length) return;
    setSaving(true);
    try {
      const saved = await teamClient.updateProfile(slug, draft, canManage ? person.id : undefined);
      if (props.onSelfSaved) await props.onSelfSaved(saved);
      else await Promise.all([refreshTeamProfile(slug, person.id), refreshTeamIndex(slug)]);
      setDraft({});
      setToast({
        type: "success",
        title: "Profile saved",
        message: canManage ? "The team profile is up to date." : "Your team profile is up to date.",
      });
    } catch (error) {
      setToast({ type: "error", title: "Could not save profile", message: errorDetail(error) });
    } finally {
      setSaving(false);
    }
  };
  return (
    <form
      aria-label="Team profile"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <fieldset disabled={saving} className={cn("grid min-w-0 gap-3", wide && "sm:grid-cols-2")}>
        {profileFields.map(({ key, label: title, limit }) => (
          <label key={key} className={label}>
            {title}
            {key === "skills" || key === "focus" ? (
              <textarea
                className={cn(control, "resize-y")}
                rows={2}
                maxLength={limit}
                value={draft[key] ?? person[key]}
                onChange={(event) => setDraft({ ...draft, [key]: event.target.value })}
              />
            ) : (
              <input
                className={control}
                maxLength={limit}
                placeholder={key === "timezone" ? "America/New_York" : undefined}
                value={draft[key] ?? person[key]}
                onChange={(event) => setDraft({ ...draft, [key]: event.target.value })}
              />
            )}
          </label>
        ))}
        {!props.onSelfSaved && (
          <label className={label}>
            Backup
            <select
              className={control}
              value={draft.backup ?? person.backup ?? ""}
              onChange={(event) => setDraft({ ...draft, backup: event.target.value })}
            >
              <option value="">None</option>
              {people
                .filter((entry) => entry.id !== person.id)
                .map((entry) => (
                  <option key={entry.id} value={entry.id}>
                    {entry.name}
                  </option>
                ))}
            </select>
          </label>
        )}
        <fieldset className="col-span-full min-w-0">
          <legend className="mb-2 text-body-xs-medium text-secondary">QA testing platforms</legend>
          <div className="flex flex-wrap gap-x-4 gap-y-2">
            {devices.map((device) => (
              <label key={device} className="flex items-center gap-2 text-body-sm-regular text-primary">
                <input
                  type="checkbox"
                  checked={selected.includes(device)}
                  onChange={(event) =>
                    setDraft({
                      ...draft,
                      devices: event.target.checked
                        ? [...selected, device]
                        : selected.filter((item) => item !== device),
                    })
                  }
                />
                {device}
              </label>
            ))}
          </div>
        </fieldset>
        <div className="col-span-full">
          <Button
            variant="primary"
            size={wide ? "md" : "sm"}
            stretch="auto"
            type="submit"
            label={saving ? "Saving" : "Save team profile"}
            disabled={!Object.keys(draft).length}
            loading={saving}
          />
        </div>
      </fieldset>
    </form>
  );
}
