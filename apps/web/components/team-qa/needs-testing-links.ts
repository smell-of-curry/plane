/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */



export type NeedsTestingItem = {
  id: string;
  identifier: string;
  title: string;
};

export const needsTestingPath = (slug: string) => `/api/workspaces/${slug}/team/qa/needs-testing/`;

export const needsTestingHref = (slug: string, identifier: string) => `/${slug}/browse/${identifier}/#qa`;

export function uniqueNeedsTesting(items: NeedsTestingItem[] | null | undefined) {
  const seen = new Set<string>();
  const rows: NeedsTestingItem[] = [];
  for (const item of items ?? []) {
    if (!item?.id || !item.identifier || !item.title || seen.has(item.id)) continue;
    seen.add(item.id);
    rows.push({ id: item.id, identifier: item.identifier, title: item.title });
  }
  return rows;
}
