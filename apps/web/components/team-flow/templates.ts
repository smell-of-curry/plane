/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import type { Presets, Stage, StageDraft, StepLinks, TemplateDraft } from "./types";

export const isPlanning = (key: string) => key === "planning" || key === "investigation";

function stageDraft(stage: Stage, links: StepLinks): StageDraft {
  return {
    ...links,
    name: stage.name,
    description: stage.description,
    owner_id: isPlanning(stage.key) ? undefined : stage.owner_id,
  };
}

export function createDraft(presets: Presets, key: string, requestId: string): TemplateDraft | null {
  const template = presets.templates.find((item) => item.key === key);
  if (!template) return null;
  const steps = template.steps.flatMap((links) => {
    const stage = presets.stages.find((item) => item.key === links.key);
    return stage ? [stageDraft(stage, links)] : [];
  });
  return {
    request_id: requestId,
    template: key,
    steps,
    acceptance: template.brief?.acceptance ?? "",
    requirements: template.brief?.requirements ?? "",
    sources: template.brief?.sources ?? "",
    repositories:
      key === "cosmetic" && presets.repositories.res ? [presets.repositories.res] : Object.values(presets.repositories),
    qa: presets.qa,
  };
}

export function addStage(steps: StageDraft[], stage: Stage): StageDraft[] {
  if (steps.some((item) => item.key === stage.key)) return steps;
  if (isPlanning(stage.key)) {
    if (steps.some((item) => isPlanning(item.key))) return steps;
    // The plan authorizes agent work. A newly added plan can never wait on that work.
    return [
      stageDraft(stage, { key: stage.key, blocked_by: [], relates_to: [], independent: true }),
      ...steps.map((item, index) =>
        index === 0 && item.independent ? { ...item, independent: false, blocked_by: [stage.key] } : item
      ),
    ];
  }
  const previous = steps.at(-1);
  return [
    ...steps,
    stageDraft(stage, {
      key: stage.key,
      blocked_by: previous ? [previous.key] : [],
      relates_to: [],
      independent: !previous,
    }),
  ];
}

export function removeStage(steps: StageDraft[], key: string): StageDraft[] {
  return steps
    .filter((step) => step.key !== key)
    .map((step, index) => ({
      ...step,
      independent: index === 0 || step.independent,
      blocked_by: step.blocked_by.filter((id) => id !== key),
      relates_to: step.relates_to.filter((id) => id !== key),
    }));
}

export function linkStage(step: StageDraft, key: string, kind: string): StageDraft {
  const updated = {
    ...step,
    blocked_by: step.blocked_by.filter((id) => id !== key),
    relates_to: step.relates_to.filter((id) => id !== key),
    independent: false,
  };
  if (kind === "blocked_by" || kind === "relates_to") updated[kind].push(key);
  return updated;
}

export function handoffLabel(step: StageDraft, steps: StageDraft[]) {
  const names = (ids: string[]) =>
    steps
      .filter((row) => ids.includes(row.key))
      .map((row) => row.name)
      .join(", ");
  if (step.independent) return "Independent";
  return (
    [
      step.blocked_by.length && `After ${names(step.blocked_by)}`,
      step.relates_to.length && `Alongside ${names(step.relates_to)}`,
    ]
      .filter(Boolean)
      .join(" · ") || "Choose a handoff"
  );
}

export function templateProblem(draft: TemplateDraft | null): string | null {
  if (!draft) return null;
  if (!draft.steps.length) return "Add at least one work item.";
  for (const step of draft.steps) {
    if (!step.name.trim()) return "Every step needs a name.";
    if (!step.description.trim()) return `Describe the work for ${step.name}.`;
    if (!step.independent && step.blocked_by.length + step.relates_to.length === 0)
      return `Choose a handoff for ${step.name} or mark it independent.`;
  }
  return null;
}

export function contextualTitle(title: string, moduleName: string | null, insideModule: boolean) {
  if (!moduleName || insideModule) return title;
  if (!/^(planning|investigation|modeling|assets|coding|res integration|review)$/i.test(title.trim())) return title;
  return `${moduleName} · ${title}`;
}
