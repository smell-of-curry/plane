/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import useSWR from "swr";
import { Button } from "@makeplane/propel/components/button";
import { CheckboxField } from "@makeplane/propel/components/checkbox-field";
import { InputField } from "@makeplane/propel/components/input-field";
import { SelectField } from "@makeplane/propel/components/select-field";
import { TextAreaField } from "@makeplane/propel/components/text-area-field";
import { flowPath, flowService } from "./client";
import { addStage, createDraft, handoffLabel, isPlanning, linkStage, removeStage, templateProblem } from "./templates";
import type { Presets, StageDraft, TemplateDraft } from "./types";

type Props = {
  workspaceSlug: string;
  projectId: string;
  leadId: string | null;
  draft: TemplateDraft | null;
  onChange: (draft: TemplateDraft | null) => void;
};

type RowProps = Pick<Props, "leadId"> & {
  presets: Presets;
  steps: StageDraft[];
  index: number;
  onChange: (steps: StageDraft[]) => void;
};

const relationOptions = [
  { value: "none", label: "No link" },
  { value: "blocked_by", label: "Blocked by" },
  { value: "relates_to", label: "Relates to" },
];

function StageRow({ presets, leadId, steps, index, onChange }: RowProps) {
  const step = steps[index];
  const original = presets.stages.find((stage) => stage.key === step.key);
  const lead = presets.owners.find((person) => person.id === leadId);
  const owners = [
    ...(isPlanning(step.key) ? [{ value: "lead", label: lead ? `Lead · ${lead.name}` : "Module lead" }] : []),
    { value: "none", label: "Unassigned" },
    ...(original?.owner_id ? [{ value: original.owner_id, label: original.owner || "Assigned agent" }] : []),
    ...presets.owners.map((person) => ({ value: person.id, label: person.name })),
  ];
  const owner = step.owner_id === undefined ? "lead" : step.owner_id || "none";
  const edit = (fields: Partial<StageDraft>) =>
    onChange(steps.map((row) => (row.key === step.key ? { ...row, ...fields } : row)));

  return (
    <details className="border-b border-subtle py-2 last:border-0">
      <summary className="cursor-pointer text-body-xs-medium text-primary">
        {step.name || original?.name}
        <span className="pl-2 text-body-xs-regular text-secondary">
          {owners.find((item) => item.value === owner)?.label || "Owner unavailable"} · {handoffLabel(step, steps)}
        </span>
      </summary>
      <div className="mt-3 space-y-2">
        <InputField
          size="md"
          orientation="vertical"
          label="Work item name"
          value={step.name}
          maxLength={255}
          onChange={(event) => edit({ name: event.target.value })}
        />
        <TextAreaField
          size="lg"
          autoResize
          maxRows={5}
          label={original?.source ? `Description from ${original.source}` : "Description"}
          value={step.description}
          maxLength={4000}
          onChange={(event) => edit({ description: event.target.value })}
        />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-body-xs-medium text-secondary">Assignee</span>
          <SelectField<string>
            aria-label={`Assignee for ${step.name}`}
            size="md"
            width="fit"
            value={owner}
            options={owners}
            onValueChange={(id) => {
              if (id) edit({ owner_id: id === "lead" ? undefined : id === "none" ? null : id });
            }}
          />
        </div>
        {steps.slice(0, index).map((other) => (
          <div key={other.key} className="flex flex-wrap items-center gap-2 text-body-xs-regular text-secondary">
            <SelectField<string>
              aria-label={`${step.name} relationship to ${other.name}`}
              size="md"
              width="fit"
              value={
                step.blocked_by.includes(other.key)
                  ? "blocked_by"
                  : step.relates_to.includes(other.key)
                    ? "relates_to"
                    : "none"
              }
              options={relationOptions}
              onValueChange={(kind) => {
                if (kind) edit(linkStage(step, other.key, kind));
              }}
            />
            <span className="min-w-0 truncate">{other.name}</span>
          </div>
        ))}
        {index > 0 && step.blocked_by.length + step.relates_to.length === 0 && (
          <CheckboxField
            size="md"
            label="This step is independent"
            checked={step.independent}
            onCheckedChange={() => edit({ independent: !step.independent })}
          />
        )}
        <Button
          stretch="auto"
          type="button"
          size="sm"
          variant="secondary"
          label="Remove step"
          onClick={() => onChange(removeStage(steps, step.key))}
        />
      </div>
    </details>
  );
}

const briefFields = [
  { key: "requirements", label: "Agreed requirements", limit: 8000 },
  { key: "sources", label: "Supporting links", limit: 2000 },
  { key: "qa", label: "QA instructions", limit: 2000 },
] as const;

export function TemplatePicker({ workspaceSlug, projectId, leadId, draft, onChange }: Props) {
  const url = projectId && workspaceSlug ? flowPath(workspaceSlug, projectId) : null;
  const { data, error, mutate } = useSWR(url, (path) => flowService.templates(path), { shouldRetryOnError: false });

  if (!url) return null;
  if (error)
    return (
      <div className="flex items-center justify-between gap-2 text-body-xs-regular text-secondary">
        Templates are unavailable.
        <Button
          stretch="auto"
          type="button"
          size="sm"
          variant="secondary"
          label="Retry"
          onClick={() => void mutate()}
        />
      </div>
    );
  if (!data) return <div className="text-body-xs-regular text-tertiary">Loading templates…</div>;
  const problem = templateProblem(draft);
  const available = data.stages.filter(
    (stage) => !draft?.steps.some((step) => step.key === stage.key || (isPlanning(step.key) && isPlanning(stage.key)))
  );
  return (
    <div className="space-y-2 border-t border-subtle pt-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-body-xs-medium text-secondary">Start from a template</span>
        <SelectField<string>
          aria-label="Start from a template"
          size="md"
          width="fit"
          value={draft?.template ?? "blank"}
          options={[
            { label: "Blank module", value: "blank" },
            ...data.templates.map((template) => ({ label: template.name, value: template.key })),
          ]}
          onValueChange={(key) => {
            if (key && key !== draft?.template) onChange(createDraft(data, key, crypto.randomUUID()));
          }}
        />
      </div>
      {draft && (
        <div key={draft.request_id} className="space-y-3">
          <div className="rounded-md border border-subtle px-3">
            {draft.steps.map((step, index) => (
              <StageRow
                key={step.key}
                index={index}
                steps={draft.steps}
                presets={data}
                leadId={leadId}
                onChange={(steps) => onChange({ ...draft, steps })}
              />
            ))}
            {available.length > 0 && (
              <div className="py-2">
                <SelectField<string>
                  aria-label="Add a step"
                  size="md"
                  width="fit"
                  value={null}
                  placeholder="Add a step"
                  options={available.map((stage) => ({ label: stage.name, value: stage.key }))}
                  onValueChange={(key) => {
                    const stage = available.find((item) => item.key === key);
                    if (stage) onChange({ ...draft, steps: addStage(draft.steps, stage) });
                  }}
                />
              </div>
            )}
          </div>
          {problem && (
            <p className="text-body-xs-regular text-danger-primary" role="alert">
              {problem}
            </p>
          )}
          <TextAreaField
            size="lg"
            label="Acceptance criteria"
            placeholder="What should a teammate verify?"
            autoResize
            maxRows={4}
            maxLength={4000}
            value={draft.acceptance}
            onChange={(event) => onChange({ ...draft, acceptance: event.target.value })}
          />
          <p className="text-body-xs-regular text-secondary">
            The module description and criteria start the brief. You can finish it on the work item.
          </p>
          <details>
            <summary className="cursor-pointer text-body-xs-medium text-secondary">
              Requirements, repositories and QA
            </summary>
            <div className="mt-3 space-y-2">
              {briefFields.map(({ key, label, limit }) => (
                <TextAreaField
                  key={key}
                  size="lg"
                  label={label}
                  autoResize
                  maxRows={4}
                  maxLength={limit}
                  value={draft[key]}
                  onChange={(event) => onChange({ ...draft, [key]: event.target.value })}
                />
              ))}
              {Object.values(data.repositories).map((repo) => (
                <CheckboxField
                  size="md"
                  key={repo}
                  label={repo}
                  checked={draft.repositories.includes(repo)}
                  onCheckedChange={() =>
                    onChange({
                      ...draft,
                      repositories: draft.repositories.includes(repo)
                        ? draft.repositories.filter((selected) => selected !== repo)
                        : [...draft.repositories, repo],
                    })
                  }
                />
              ))}
              {draft.repositories.length === 0 && (
                <p className="text-body-xs-regular text-secondary">
                  Automatic engineering needs a configured repository.
                </p>
              )}
            </div>
          </details>
        </div>
      )}
    </div>
  );
}
