/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

export const UPDATE_CHECK_INTERVAL_MS = 15 * 60 * 1000;
export const UPDATE_MAX_ATTEMPTS = 3;
export const UPDATE_MAX_BYTES = 250 * 1024 * 1024;

export type MobileRelease = {
  version: string;
  build: number;
  size: number;
  sha256: string;
  notes: string;
};

export type MobileManifest = {
  android: MobileRelease | null;
};

export type InstalledApp = {
  packageName: string;
  versionCode: number;
  versionName: string;
  signingCertSha256: string;
};

export type ApkIdentity = InstalledApp;

const HEX64 = /^[a-f0-9]{64}$/;
const PACKAGE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/;

export function normalizeSha256(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const hex = value.trim().toLowerCase().replace(/:/g, "");
  return HEX64.test(hex) ? hex : null;
}

export function parseBuild(value: unknown): number | null {
  const build = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  return typeof build === "number" && Number.isSafeInteger(build) && build > 0 ? build : null;
}

export function parseSize(value: unknown): number | null {
  const size = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  return typeof size === "number" && Number.isSafeInteger(size) && size > 0 && size <= UPDATE_MAX_BYTES ? size : null;
}

export function parseRelease(value: unknown): MobileRelease | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  const version = typeof row.version === "string" ? row.version.trim() : "";
  const build = parseBuild(row.build);
  const size = parseSize(row.size);
  const sha256 = normalizeSha256(row.sha256);
  const notes = typeof row.notes === "string" ? row.notes.trim().slice(0, 2000) : "";
  if (!version || version.length > 64 || !build || !size || !sha256) return null;
  return { version, build, size, sha256, notes };
}

export function parseManifest(value: unknown): MobileManifest | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  if (!("ios" in row) || !("android" in row)) return null;
  const android = row.android == null ? null : parseRelease(row.android);
  if (row.android != null && !android) return null;
  return { android };
}

export function newerBuild(remote: number, local: number) {
  return Number.isSafeInteger(remote) && Number.isSafeInteger(local) && remote > local && local >= 0;
}

export function updatesAllowed(platform: string, demo: boolean, signedIn: boolean) {
  return platform === "android" && !demo && signedIn;
}

export function shouldAutoCheck(options: {
  allowed: boolean;
  now: number;
  lastCheckAt: number | null;
  intervalMs?: number;
  force?: boolean;
}) {
  if (!options.allowed) return false;
  if (options.force) return true;
  if (options.lastCheckAt == null) return true;
  return options.now - options.lastCheckAt >= (options.intervalMs ?? UPDATE_CHECK_INTERVAL_MS);
}

export function retryWaitMs(attempt: number) {
  const step = Number.isSafeInteger(attempt) && attempt > 0 ? attempt : 0;
  return Math.min(8000, 400 * 2 ** step);
}

export function retryableStatus(status: number) {
  return status === 0 || status === 408 || status === 429 || status >= 500;
}

export function canRetry(status: number, attempt: number, max = UPDATE_MAX_ATTEMPTS) {
  return attempt + 1 < max && retryableStatus(status);
}

export function validPackageName(value: string) {
  return PACKAGE.test(value);
}

export function verifyApk(options: {
  size: number;
  sha256: string;
  apk: ApkIdentity;
  advertised: MobileRelease;
  installed: InstalledApp;
}): { ok: true } | { ok: false; reason: string } {
  const sha256 = normalizeSha256(options.sha256);
  const installedCert = normalizeSha256(options.installed.signingCertSha256);
  const apkCert = normalizeSha256(options.apk.signingCertSha256);
  if (options.size !== options.advertised.size) return { ok: false, reason: "The download size does not match." };
  if (!sha256 || sha256 !== options.advertised.sha256)
    return { ok: false, reason: "The download checksum does not match." };
  if (!validPackageName(options.installed.packageName) || options.apk.packageName !== options.installed.packageName)
    return { ok: false, reason: "The download is not this Plane app." };
  if (options.apk.versionCode !== options.advertised.build)
    return { ok: false, reason: "The download version does not match." };
  if (!newerBuild(options.apk.versionCode, options.installed.versionCode))
    return { ok: false, reason: "The download is not newer than this install." };
  if (options.advertised.version && options.apk.versionName && options.apk.versionName !== options.advertised.version)
    return { ok: false, reason: "The download version name does not match." };
  if (!installedCert || !apkCert || apkCert !== installedCert)
    return { ok: false, reason: "The download signing certificate does not match." };
  return { ok: true };
}

export function shouldOffer(options: {
  allowed: boolean;
  release: MobileRelease | null;
  installedBuild: number;
  dismissedBuild: number | null;
  manual: boolean;
}) {
  if (!options.allowed || !options.release) return false;
  if (!newerBuild(options.release.build, options.installedBuild)) return false;
  if (!options.manual && options.dismissedBuild === options.release.build) return false;
  return true;
}
