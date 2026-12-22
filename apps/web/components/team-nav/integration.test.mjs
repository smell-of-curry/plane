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

test("workspace owns one EventSource, team:refresh, and the index SWR key", () => {
  const live = read("components/team-nav/live.tsx");
  const helpers = read("components/team-nav/helpers.ts");
  const sidebar = read("app/(all)/[workspaceSlug]/(projects)/sidebar.tsx");
  assert.match(sidebar, /TeamSidebarSections/);
  const layout = read("app/(all)/[workspaceSlug]/(projects)/layout.tsx");
  assert.match(layout, /<TeamLive /);
  assert.match(layout, /<TeamNotificationEffects /);
  assert.doesNotMatch(read("components/team-nav/use-team-index.ts"), /addEventListener/);
  assert.match(sidebar, /<TeamNotifications /);
  assert.match(read("components/team/conversation.tsx"), /createPortal\(actions, actionsHost\)/);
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

test("project nav and tabs keep design boards without duplicate team chat shortcut", () => {
  const accordion = read("components/workspace/sidebar/project-navigation.tsx");
  const tabs = read("components/navigation/use-navigation-items.ts");
  assert.match(accordion, /\/boards/);
  assert.match(tabs, /\/boards/);
  assert.doesNotMatch(accordion, /team_chat|Team chat|people\/\?project=/);
  assert.doesNotMatch(tabs, /team_chat|Team chat|people\/\?project=/);
  assert.equal((accordion.match(/kanban/gi) || []).length, 1);
  assert.equal((tabs.match(/kanban/gi) || []).length, 1);
});

test("home activity composer uses compact audience select", () => {
  const activity = read("components/team-nav/home-activity.tsx");
  assert.match(activity, /appearance-none/);
  assert.match(activity, /ChevronDownOutline/);
  assert.match(activity, /pointer-events-none/);
  assert.match(activity, /Choose audience/);
  assert.match(activity, /aria-label="Choose audience"/);
  assert.doesNotMatch(activity, /Choose who can see this update/);
});

test("opening a room replaces the directory and the composer keeps its tools together", () => {
  const page = read("components/team/page.tsx");
  assert.doesNotMatch(page, /Pick a conversation|md:w-80/);
  assert.match(page, /!roomId \? \(\s*<TeamSidebar/);
  const sidebar = read("components/team-nav/sidebar-sections.tsx");
  const roomOptions = read("components/team-nav/room-options.tsx");
  assert.match(sidebar, /View all/);
  assert.doesNotMatch(sidebar, /\{data &&[\s\S]*View all[\s\S]*MembersOutline[\s\S]*\)\s*\}\s*<\/>\s*\);/);
  assert.match(sidebar, /people &&[\s\S]*View all/);
  assert.match(sidebar, /<PinButton/);
  assert.match(sidebar, /<RoomOptions/);
  assert.match(sidebar, /sidebarSectionUnread/);
  assert.match(roomOptions, /ContextMenu/);
  assert.match(roomOptions, /F10/);
  assert.match(roomOptions, /saveSidebarHide/);
  assert.match(read("components/team/sidebar.tsx"), /Show in sidebar/);
  assert.match(sidebar, /<Sortable/);
  const composer = read("components/team/conversation.tsx").split("data-composer").at(-1);
  assert.ok(composer.indexOf("Attach files") < composer.indexOf("Write a message"));
  assert.ok(composer.indexOf("Write a message") < composer.indexOf("Request type"));
  assert.ok(composer.indexOf("Request type") < composer.indexOf("Send message"));
});

test("home activity sits above widgets and Your Work lists outstanding requests", () => {
  const home = read("components/home/root.tsx");
  const profile = read("app/(all)/[workspaceSlug]/(projects)/profile/[userId]/page.tsx");
  assert.match(home, /TeamHomeActivity/);
  assert.ok(home.indexOf("<TeamHomeActivity") < home.indexOf("<DashboardWidgets"));
  assert.match(profile, /TeamOutstandingRequests/);
});
