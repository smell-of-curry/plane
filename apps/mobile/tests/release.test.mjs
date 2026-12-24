/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const require = createRequire(import.meta.url);
const config = require("../app.json").expo;
const identity = {
  name: "Café Plane",
  slug: "cafe-plane",
  identifier: "org.example.cafe",
  origin: "https://cafe.example.org",
  scheme: "cafe",
  workspace: "store",
  projectId: "11111111-1111-4111-8111-111111111111",
};

test("release config preserves update, link and push identity without hosted versioning", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "plane-release-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const entry = join(dir, "config.cjs");
  copyFileSync(new URL("../app.config.js", import.meta.url), entry);
  const read = () => require(entry)({ config });
  const setIdentity = (value) => writeFileSync(join(dir, "app.private.json"), JSON.stringify(value));
  delete process.env.PLANE_RELEASE_PLATFORM;
  delete process.env.PLANE_BUILD_NUMBER;
  assert.equal(read().ios.bundleIdentifier, "com.example.plane");
  process.env.PLANE_RELEASE_PLATFORM = "ios";
  assert.throws(read, /build number/);
  process.env.PLANE_BUILD_NUMBER = "19";
  assert.throws(read, /Missing release identity/);
  setIdentity({ ...identity, identifier: "com.example.plane" });
  assert.throws(read, /sample deployment/);
  setIdentity(identity);
  const ios = read();
  assert.equal(ios.name, "Cafe Plane");
  assert.equal(ios.ios.infoPlist.CFBundleDisplayName, identity.name);
  assert.equal(ios.ios.bundleIdentifier, identity.identifier);
  assert.equal(ios.ios.buildNumber, "19");
  assert.deepEqual(ios.ios.associatedDomains, ["applinks:cafe.example.org"]);
  assert.equal(ios.extra.eas.projectId, identity.projectId);
  process.env.PLANE_RELEASE_PLATFORM = "android";
  const android = read();
  assert.equal(android.name, identity.name);
  assert.equal(android.android.package, identity.identifier);
  assert.equal(android.android.versionCode, 19);
  assert.equal(android.android.intentFilters[0].data[0].pathPrefix, "/store/people/");
  for (const invalid of ["", "019", "0", "-1", "1e3", "1.5", "2100000001"]) {
    process.env.PLANE_BUILD_NUMBER = invalid;
    assert.throws(read, /build number/);
  }
});
