/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  canRetry,
  newerBuild,
  parseManifest,
  parseRelease,
  retryWaitMs,
  retryableStatus,
  shouldAutoCheck,
  shouldOffer,
  updatesAllowed,
  verifyApk,
} from "../lib/update.ts";

const sha = "a".repeat(64);
const release = { version: "1.2.0", build: 12, size: 4096, sha256: sha, notes: "Fixes" };
const installed = {
  packageName: "com.example.plane",
  versionCode: 11,
  versionName: "1.1.0",
  signingCertSha256: "b".repeat(64),
};
const apk = { ...installed, versionCode: 12, versionName: "1.2.0" };

test("manifest parsing accepts a published Android build and rejects incomplete rows", () => {
  assert.deepEqual(parseRelease(release), release);
  assert.equal(parseRelease({ ...release, sha256: "nope" }), null);
  assert.equal(parseRelease({ ...release, build: 0 }), null);
  assert.equal(parseRelease({ ...release, size: 0 }), null);
  assert.deepEqual(parseManifest({ ios: null, android: release }), { android: release });
  assert.deepEqual(parseManifest({ ios: { version: "1.0.0", build: 7, invite_url: null }, android: release }), {
    android: release,
  });
  assert.equal(parseManifest({ android: release }), null);
  assert.equal(parseManifest({ ios: null, android: { version: "1" } }), null);
  assert.deepEqual(parseManifest({ ios: null, android: null }), { android: null });
});

test("only a higher versionCode is treated as newer", () => {
  assert.equal(newerBuild(12, 11), true);
  assert.equal(newerBuild(11, 11), false);
  assert.equal(newerBuild(10, 11), false);
  assert.equal(newerBuild(12, -1), false);
});

test("automatic checks stay off iOS, demo, and signed-out sessions", () => {
  assert.equal(updatesAllowed("android", false, true), true);
  assert.equal(updatesAllowed("ios", false, true), false);
  assert.equal(updatesAllowed("android", true, true), false);
  assert.equal(updatesAllowed("android", false, false), false);
  assert.equal(shouldAutoCheck({ allowed: false, now: 20, lastCheckAt: null }), false);
  assert.equal(shouldAutoCheck({ allowed: true, now: 20, lastCheckAt: null }), true);
  assert.equal(shouldAutoCheck({ allowed: true, now: 20, lastCheckAt: 10, intervalMs: 15 }), false);
  assert.equal(shouldAutoCheck({ allowed: true, now: 30, lastCheckAt: 10, intervalMs: 15 }), true);
  assert.equal(shouldAutoCheck({ allowed: true, now: 20, lastCheckAt: 10, intervalMs: 15, force: true }), true);
});

test("retry waits grow and stop for auth, missing builds, and the attempt cap", () => {
  assert.equal(retryWaitMs(0), 400);
  assert.equal(retryWaitMs(1), 800);
  assert.equal(retryWaitMs(8), 8000);
  assert.equal(retryableStatus(0), true);
  assert.equal(retryableStatus(503), true);
  assert.equal(retryableStatus(429), true);
  assert.equal(retryableStatus(401), false);
  assert.equal(retryableStatus(404), false);
  assert.equal(canRetry(503, 0), true);
  assert.equal(canRetry(503, 2), false);
  assert.equal(canRetry(401, 0), false);
});

test("an update offer needs a newer Android build and respects a Later tap unless the check is manual", () => {
  const base = { allowed: true, release, installedBuild: 11, dismissedBuild: null, manual: false };
  assert.equal(shouldOffer(base), true);
  assert.equal(shouldOffer({ ...base, installedBuild: 12 }), false);
  assert.equal(shouldOffer({ ...base, dismissedBuild: 12 }), false);
  assert.equal(shouldOffer({ ...base, dismissedBuild: 12, manual: true }), true);
  assert.equal(shouldOffer({ ...base, allowed: false }), false);
  assert.equal(shouldOffer({ ...base, release: null }), false);
});

test("APK verification requires matching size, checksum, package, version and signing certificate", () => {
  const ok = verifyApk({
    size: 4096,
    sha256: sha,
    apk,
    advertised: release,
    installed,
  });
  assert.equal(ok.ok, true);
  assert.equal(verifyApk({ size: 1, sha256: sha, apk, advertised: release, installed }).ok, false);
  assert.equal(verifyApk({ size: 4096, sha256: "c".repeat(64), apk, advertised: release, installed }).ok, false);
  assert.equal(
    verifyApk({
      size: 4096,
      sha256: sha,
      apk: { ...apk, packageName: "com.other.app" },
      advertised: release,
      installed,
    }).ok,
    false
  );
  assert.equal(
    verifyApk({ size: 4096, sha256: sha, apk: { ...apk, versionCode: 13 }, advertised: release, installed }).ok,
    false
  );
  assert.equal(
    verifyApk({
      size: 4096,
      sha256: sha,
      apk: { ...apk, signingCertSha256: "d".repeat(64) },
      advertised: release,
      installed,
    }).ok,
    false
  );
  assert.equal(
    verifyApk({
      size: 4096,
      sha256: sha,
      apk: { ...apk, versionCode: 11, versionName: "1.1.0" },
      advertised: { ...release, build: 11 },
      installed,
    }).ok,
    false
  );
});
