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

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (relative) => readFileSync(join(root, relative), "utf8");
const project = "app/(all)/[workspaceSlug]/(projects)/projects/(detail)/[projectId]";
const settings = "app/(all)/[workspaceSlug]/(settings)/settings/projects/[projectId]";

test("disabled Board is hidden from both project navigations", () => {
  for (const file of [
    "components/workspace/sidebar/project-navigation.tsx",
    "components/navigation/use-navigation-items.ts",
  ])
    assert.match(read(file), /shouldRender: project\?\.board_view !== false/);
});

test("direct Board access checks the flag before loading boards", () => {
  const page = read(`${project}/boards/page.tsx`);
  const guard = page.indexOf("board_view === false");
  assert.ok(guard > -1 && guard < page.indexOf("<ProjectBoards"));
});

test("project settings saves the Board flag", () => {
  assert.match(read("app/routes/core.ts"), /settings\/projects\/:projectId\/features\/board"/);
  assert.match(read(`${settings}/features/board/page.tsx`), /featureProperty="board_view"/);
  const constants = read("../../packages/constants/src/settings/project.ts");
  assert.match(constants, /PROJECT_SETTINGS\["features_board"\]/);
});

test("sidebar drops Agent activity and Arrange People but keeps pins and View all", () => {
  const sidebar = read("components/team-nav/sidebar-sections.tsx");
  assert.doesNotMatch(sidebar, /Agent activity|directory=agents/);
  assert.match(sidebar, /<PinButton/);
  assert.match(sidebar, /View all/);
  const order = read("components/team-nav/order-settings.tsx");
  assert.doesNotMatch(order, /sidebarRows\(data, "people"\)|\["groups", "people"\]|sectionLabel\[kind\]/);
});
