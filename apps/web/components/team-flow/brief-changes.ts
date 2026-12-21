/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import type { Brief } from "./types";

export const fields = [
  { key: "outcome", label: "Expected outcome", limit: 2000 },
  { key: "requirements", label: "Agreed requirements", limit: 8000 },
  { key: "acceptance", label: "Acceptance criteria", limit: 4000 },
  { key: "decisions", label: "Decisions", limit: 4000 },
  { key: "questions", label: "Open questions", limit: 2000 },
  { key: "sources", label: "Sources and discussion links", limit: 2000 },
] as const;

// Preserve changes by other editors to fields the local author never touched.
export function mergeBrief(base: Brief, edited: Brief, latest: Brief) {
  const merged = { ...latest };
  const conflicts = fields.filter(({ key }) => {
    if (base[key] === edited[key]) return false;
    merged[key] = edited[key];
    return latest[key] !== base[key] && latest[key] !== edited[key];
  });
  return { merged, conflicts };
}
