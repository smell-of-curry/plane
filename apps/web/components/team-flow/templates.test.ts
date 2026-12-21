/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { describe, expect, it } from "vitest";
import { mergeBrief } from "./brief-changes";
import {
  addStage,
  contextualTitle,
  createDraft,
  handoffLabel,
  linkStage,
  removeStage,
  templateProblem,
} from "./templates";
import type { Presets, Stage, TemplateDraft } from "./types";

const stage = (key: string, name: string): Stage => ({
  key,
  name,
  description: `Check ${name}`,
  owner: null,
  owner_id: null,
  role: null,
  source: null,
});

const presets: Presets = {
  owners: [],
  qa: "Check the target device.",
  repositories: { beh: "addon", res: "resources" },
  stages: [
    stage("planning", "Planning"),
    stage("assets", "Assets"),
    { ...stage("coding", "Coding"), owner_id: "agent", owner: "Developer", role: "engineer" },
  ],
  templates: [
    { key: "custom", name: "Custom", steps: [] },
    { key: "cosmetic", name: "Cosmetic", steps: [] },
    {
      key: "feature",
      name: "Feature",
      steps: [
        { key: "planning", blocked_by: [], relates_to: [], independent: true },
        { key: "assets", blocked_by: ["planning"], relates_to: [], independent: false },
        { key: "coding", blocked_by: ["planning"], relates_to: ["assets"], independent: false },
      ],
    },
  ],
};

const feature = () => createDraft(presets, "feature", "attempt-one") as TemplateDraft;

describe("module template preview", () => {
  it("keeps blank modules separate and proposes only resource work for cosmetic changes", () => {
    expect(createDraft(presets, "blank", "unused")).toBeNull();
    expect(createDraft(presets, "cosmetic", "id")?.repositories).toEqual(["resources"]);
    expect(templateProblem(createDraft(presets, "custom", "id"))).toContain("Add at least one");
  });

  it("keeps a lead default distinct from unassigned and previews parallel work", () => {
    const draft = feature();
    expect(draft.steps.map((item) => item.owner_id)).toEqual([undefined, null, "agent"]);
    expect(handoffLabel(draft.steps[2], draft.steps)).toBe("After Planning · Alongside Assets");
    expect(templateProblem(draft)).toBeNull();
  });

  it("removes dangling links and prompts for an explicit independent start", () => {
    const draft = feature();
    const steps = removeStage(draft.steps, "planning");
    expect(steps[0].independent).toBe(true);
    expect(steps[1].blocked_by).toEqual([]);
    const orphan = linkStage(steps[1], "assets", "none");
    expect(templateProblem({ ...draft, steps: [steps[0], orphan] })).toContain("Choose a handoff");
    expect(templateProblem({ ...draft, steps: [steps[0], { ...orphan, independent: true }] })).toBeNull();
    expect(linkStage(steps[1], "assets", "blocked_by").relates_to).toEqual([]);
    expect(addStage(steps, presets.stages[1])).toBe(steps);
    expect(addStage(steps, presets.stages[0])[0].key).toBe("planning");
    expect(draft.steps[2].blocked_by).toEqual(["planning"]);
  });

  it("changes a displayed stage title only outside its module", () => {
    expect(contextualTitle("Coding", "Dynamax/Gmax", false)).toBe("Dynamax/Gmax · Coding");
    expect(contextualTitle("Coding", "Dynamax/Gmax", true)).toBe("Coding");
    expect(contextualTitle("Review battle timing", "Feature", false)).toBe("Review battle timing");
    expect(contextualTitle("Planning", null, false)).toBe("Planning");
  });

  it("preserves concurrent decisions and identifies overlapping changes", () => {
    const base = {
      version: 1,
      outcome: "",
      acceptance: "",
      requirements: "",
      questions: "",
      decisions: "",
      sources: "",
    };
    const mine = { ...base, outcome: "Flight", acceptance: "Test a landing" };
    const latest = { ...base, version: 2, decisions: "No wings", acceptance: "Test a turn" };
    const result = mergeBrief(base, mine, latest);
    expect(result.merged).toEqual({ ...mine, decisions: "No wings", version: 2 });
    expect(result.conflicts.map((field) => field.key)).toEqual(["acceptance"]);
    expect(mergeBrief(base, { ...mine, acceptance: latest.acceptance }, latest).conflicts).toHaveLength(0);
  });
});
