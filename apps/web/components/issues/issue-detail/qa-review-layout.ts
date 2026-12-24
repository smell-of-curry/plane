/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

/** Matches the detail-page breakpoint where the properties sidebar is in-flow. */
export const QA_REVIEW_SIDEBAR_MIN_WIDTH = 768;

export function isQaReviewName(name?: string | null) {
  return (name ?? "").trim().toLowerCase() === "review";
}

/** Same gate the detail page uses to lift Review and QA above the description. */
export function isQaEnabledReview(input: {
  name?: string | null;
  canUseTeam: boolean;
  hasUser: boolean;
  isArchived: boolean;
  archivedAt?: string | null;
}) {
  return input.hasUser && input.canUseTeam && !input.isArchived && !input.archivedAt && isQaReviewName(input.name);
}

/**
 * QA reviews move state/priority/assignees/dates into Properties so "What to test" sits higher.
 * Meta row stays for general issues, peek, and when the desktop sidebar is collapsed.
 */
export function qaReviewPropertyPlacement(input: {
  qaReview: boolean;
  width: number;
  sidebarCollapsed: boolean | undefined;
}) {
  const mobile = input.width < QA_REVIEW_SIDEBAR_MIN_WIDTH;
  const sidebarOpen = !mobile && input.sidebarCollapsed !== true;
  return {
    hideMetaRow: input.qaReview && (mobile || sidebarOpen),
    showPrimaryInSidebar: input.qaReview && sidebarOpen,
    showPrimaryInMobileProperties: input.qaReview && mobile,
  };
}
