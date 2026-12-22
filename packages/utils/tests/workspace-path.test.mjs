/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { publicWorkspaceUrl, scopedWorkspacePath, workspacePath, publicWorkspacePath } from "../src/workspace-path.ts";

const origin = "https://plane.example.test";
const clean = (value) => publicWorkspaceUrl(value, origin, "studio");
test("workspace URLs round-trip, with project IDs and message anchors preserved", () => {
  for (const suffix of [
    "/projects/p/issues/i/",
    "/people/d/?message=42#thread",
    "/mobile-apps/",
    "/browse/ABC-7/",
    "/settings/members/",
    "/projects/p/boards/?board=b",
    "/projects/p/pages/?folder=parent",
    "/projects/p/pages/child/#outline",
  ]) {
    assert.equal(clean("/studio" + suffix), suffix);
    assert.equal(clean(origin + "/studio" + suffix), origin + suffix);
    assert.equal(clean(suffix), suffix);
    const path = suffix.split("?")[0];
    assert.equal(scopedWorkspacePath(path, "studio"), "/studio" + path);
  }
  assert.equal(clean("/studio/"), "/home/");
  assert.equal(clean("/studio?x=1#here"), "/home/?x=1#here");
  assert.equal(scopedWorkspacePath("/home/", "studio"), "/studio/");
});
test("workspace routing leaves other origins, other slugs, authentication and transport alone", () => {
  for (const path of [
    "/",
    "/settings/profile/general/",
    "/api/workspaces/studio/",
    "/auth/",
    "/live/team/studio/events",
    "/other/projects/",
    "/studio/api/",
    "/studio-other/people/",
    "/studio//other",
    "//outside.org/studio/people/",
    "https://outside.org/studio/people/",
  ]) {
    assert.equal(clean(path), path);
  }
  assert.equal(workspacePath("/settings/profile/notifications/"), false);
  assert.equal(publicWorkspacePath("/studio/people/", ""), "/studio/people/");
  assert.equal(scopedWorkspacePath("/people/", ""), "/people/");
});
