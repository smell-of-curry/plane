/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useState } from "react";
import useSWR from "swr";
import { Button } from "@makeplane/propel/components/button";
import { SelectField } from "@makeplane/propel/components/select-field";
import { TextAreaField } from "@makeplane/propel/components/text-area-field";
import { fields, mergeBrief } from "./brief-changes";
import { flowService } from "./client";
import type { Brief, FlowDetail } from "./types";

function Sources({ text }: { text: string }) {
  return text.split(/(\s+)/).map((part, index) => {
    if (!/^https?:\/\//i.test(part) && !/^\/[^/\\]/.test(part)) return part;
    return (
      <a key={index} href={part} target="_blank" rel="noopener noreferrer" className="text-accent-primary underline">
        {part}
      </a>
    );
  });
}

export function BriefText({ brief }: { brief: Brief }) {
  const filled = fields.filter(({ key }) => brief[key]);
  if (filled.length === 0) return <p className="text-secondary">No brief yet.</p>;
  return (
    <dl className="space-y-2">
      {filled.map(({ key, label }) => (
        <div key={key}>
          <dt className="text-body-xs-medium text-secondary">{label}</dt>
          <dd className="break-words whitespace-pre-wrap text-primary">
            {key === "sources" ? <Sources text={brief[key]} /> : brief[key]}
          </dd>
        </div>
      ))}
    </dl>
  );
}

type EditProps = {
  base: Brief;
  draft: Brief;
  current: Brief;
  busy: boolean;
  onChange: (value: Brief | null) => void;
  onMerge: (next: Brief) => void;
  onSave: () => void;
};

export function BriefEditor({ base, draft, current, busy, onChange, onMerge, onSave }: EditProps) {
  const conflict = draft.version !== current.version;
  const { merged, conflicts } = mergeBrief(base, draft, current);
  return (
    <div className="space-y-3">
      {conflict && (
        <div className="space-y-2 rounded-md border border-subtle p-3">
          <p className="text-body-xs-medium" role="alert">
            The brief changed. Compare the saved version with your edits below.
          </p>
          <BriefText brief={current} />
          {conflicts.map(({ key, label }) => (
            <div key={key} className="flex flex-wrap items-center justify-between gap-2">
              <span>{label} changed in both versions.</span>
              <Button
                stretch="auto"
                size="sm"
                variant="secondary"
                label="Use saved value"
                onClick={() => onChange({ ...draft, [key]: current[key] })}
              />
            </div>
          ))}
          <Button
            stretch="auto"
            size="sm"
            variant="secondary"
            label={conflicts.length ? "Keep my conflicting edits" : `Merge with version ${current.version}`}
            onClick={() => onMerge(merged)}
          />
        </div>
      )}
      {fields.map(({ key, label, limit }) => (
        <TextAreaField
          key={key}
          label={label}
          size="lg"
          autoResize
          maxRows={6}
          maxLength={limit}
          value={draft[key]}
          disabled={busy}
          onChange={(event) => onChange({ ...draft, [key]: event.target.value })}
        />
      ))}
      <div className="flex flex-wrap justify-end gap-2">
        <Button
          stretch="auto"
          size="sm"
          variant="secondary"
          label="Discard edits"
          disabled={busy}
          onClick={() => onChange(null)}
        />
        <Button
          stretch="auto"
          size="sm"
          variant="primary"
          label="Save brief"
          loading={busy}
          disabled={conflict || busy}
          onClick={onSave}
        />
      </div>
    </div>
  );
}

export function BriefHistory({ path, versions }: { path: string; versions: FlowDetail["versions"] }) {
  const [version, setVersion] = useState<number | null>(null);
  const { data, error } = useSWR(
    version ? ([path, version] as const) : null,
    ([url, revision]) => flowService.revision(url, revision),
    { shouldRetryOnError: false }
  );
  if (!versions.length) return null;
  return (
    <details>
      <summary className="cursor-pointer text-body-xs-medium text-secondary">Brief history</summary>
      <div className="mt-2 space-y-2">
        <SelectField<string>
          aria-label="Preview saved brief"
          size="md"
          placeholder="Choose a version"
          value={version?.toString() ?? null}
          onValueChange={(value) => setVersion(value ? Number(value) : null)}
          options={versions.map((item) => ({
            value: String(item.version),
            label: `v${item.version} · ${item.actor__display_name || "Former member"} · ${new Date(item.created_at).toLocaleString()}`,
          }))}
        />
        {error ? <p role="alert">Revision unavailable.</p> : data && <BriefText brief={data} />}
      </div>
    </details>
  );
}
