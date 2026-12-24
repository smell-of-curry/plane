/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

export type THomePeekMountState = {
  isPeekOpen: boolean;
  hasOpenedPeek: boolean;
};

/**
 * Closed home skips the work-item peek chunk until the issue-detail store flag opens it.
 * After the first open, keep the host mounted so a later open does not drop the loaded
 * overview root. IssuePeekOverview itself still mounts only while isPeekOpen, which is
 * when Escape, outside-click, exit transition, and in-peek work-item links are needed.
 */
export function shouldMountHomePeek(state: THomePeekMountState): boolean {
  return state.isPeekOpen || state.hasOpenedPeek;
}
