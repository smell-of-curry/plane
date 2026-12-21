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

test("people routes register TeamPage wrappers", () => {
  const routes = read("app/routes/core.ts");
  assert.match(routes, /:workspaceSlug\/people"/);
  assert.match(routes, /:workspaceSlug\/people\/:roomId/);
  assert.match(read("app/(all)/[workspaceSlug]/(projects)/people/page.tsx"), /TeamPage/);
  assert.match(read("app/(all)/[workspaceSlug]/(projects)/people/page.tsx"), /@\/components\/team\/page/);
  assert.match(read("app/(all)/[workspaceSlug]/(projects)/people/[roomId]/page.tsx"), /roomId=\{params.roomId\}/);
});

test("sidebar owns one EventSource, team:refresh, and the index SWR key", () => {
  const live = read("components/team-nav/live.tsx");
  const helpers = read("components/team-nav/helpers.ts");
  const sidebar = read("app/(all)/[workspaceSlug]/(projects)/sidebar.tsx");
  assert.match(sidebar, /TeamSidebarSections/);
  assert.match(live, /new EventSource/);
  assert.match(live, /team:refresh|TEAM_REFRESH_EVENT/);
  assert.match(live, /addEventListener\("message"/);
  assert.match(live, /addEventListener\("focus"/);
  assert.match(helpers, /"\/api\/workspaces\/" \+ workspaceSlug \+ "\/team\/index\/"/);
});

test("workspace header keeps customize nav and footer", () => {
  const wrapper = read("components/sidebar/sidebar-wrapper.tsx");
  assert.match(wrapper, /WorkspaceAvatar|WorkspaceLogo/);
  assert.match(wrapper, /customize_navigation/);
  assert.match(wrapper, /WorkspaceSidebarFooter/);
});

test("project nav keeps design boards and adds Team chat without extra Kanban", () => {
  const accordion = read("components/workspace/sidebar/project-navigation.tsx");
  const tabs = read("components/navigation/use-navigation-items.ts");
  assert.match(accordion, /\/boards/);
  assert.match(tabs, /\/boards/);
  assert.match(accordion, /people\/\?project=/);
  assert.match(tabs, /people\/\?project=/);
  assert.equal((accordion.match(/kanban/gi) || []).length, 1);
  assert.equal((tabs.match(/kanban/gi) || []).length, 1);
});

test("home activity sits above widgets and Your Work lists outstanding requests", () => {
  const home = read("components/home/root.tsx");
  const profile = read("app/(all)/[workspaceSlug]/(projects)/profile/[userId]/page.tsx");
  assert.match(home, /TeamHomeActivity/);
  assert.ok(home.indexOf("<TeamHomeActivity") < home.indexOf("<DashboardWidgets"));
  assert.match(profile, /TeamOutstandingRequests/);
});
