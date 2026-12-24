/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { isQaEnabledReview, isQaReviewName, qaReviewPropertyPlacement } from "./qa-review-layout.ts";

const dir = dirname(fileURLToPath(import.meta.url));
const read = (name) => readFileSync(join(dir, name), "utf8");

test("only staff Review work items count as QA-enabled reviews", () => {
  assert.equal(isQaReviewName(" Review "), true);
  assert.equal(isQaReviewName("review notes"), false);
  assert.equal(
    isQaEnabledReview({ name: "Review", canUseTeam: true, hasUser: true, isArchived: false, archivedAt: null }),
    true
  );
  assert.equal(
    isQaEnabledReview({ name: "Review", canUseTeam: false, hasUser: true, isArchived: false }),
    false
  );
  assert.equal(
    isQaEnabledReview({ name: "Bug", canUseTeam: true, hasUser: true, isArchived: false }),
    false
  );
  assert.equal(
    isQaEnabledReview({ name: "Review", canUseTeam: true, hasUser: true, isArchived: true }),
    false
  );
});

test("QA reviews hide the title meta row only when Properties can host the editors", () => {
  assert.deepEqual(qaReviewPropertyPlacement({ qaReview: false, width: 1200, sidebarCollapsed: false }), {
    hideMetaRow: false,
    showPrimaryInSidebar: false,
    showPrimaryInMobileProperties: false,
  });
  assert.deepEqual(qaReviewPropertyPlacement({ qaReview: true, width: 1200, sidebarCollapsed: false }), {
    hideMetaRow: true,
    showPrimaryInSidebar: true,
    showPrimaryInMobileProperties: false,
  });
  assert.deepEqual(qaReviewPropertyPlacement({ qaReview: true, width: 1200, sidebarCollapsed: true }), {
    hideMetaRow: false,
    showPrimaryInSidebar: false,
    showPrimaryInMobileProperties: false,
  });
  assert.deepEqual(qaReviewPropertyPlacement({ qaReview: true, width: 390, sidebarCollapsed: true }), {
    hideMetaRow: true,
    showPrimaryInSidebar: false,
    showPrimaryInMobileProperties: true,
  });
});

test("detail, sidebar, and mobile fallback follow the QA placement flags", () => {
  const main = read("main-content.tsx");
  const sidebar = read("sidebar.tsx");
  const sections = read("sidebar-sections.tsx");
  const peekDetail = readFileSync(join(dir, "../peek-overview/issue-detail.tsx"), "utf8");
  const peekView = readFileSync(join(dir, "../peek-overview/view.tsx"), "utf8");
  const peekProperties = readFileSync(join(dir, "../peek-overview/properties.tsx"), "utf8");

  assert.match(main, /isQaEnabledReview/);
  assert.match(main, /hideMetaRow/);
  assert.match(main, /showPrimaryInMobileProperties/);
  assert.match(sidebar, /showPrimaryInSidebar/);
  assert.match(sections, /showPrimaryProperties/);
  assert.match(sections, /layout="sidebar"/);
  assert.match(peekProperties, /showPrimaryProperties/);
  assert.doesNotMatch(peekDetail, /hideMetaRow/);
  assert.match(peekDetail, /<IssueDetailMetaRow/);
  assert.doesNotMatch(peekView, /showPrimaryProperties/);
});
