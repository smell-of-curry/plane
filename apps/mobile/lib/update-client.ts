/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { fetch as streamFetch } from "expo/fetch";
import Constants from "expo-constants";
import { Directory, File, FileMode, Paths } from "expo-file-system";
import { Platform } from "react-native";
import PlaneUpdate from "../modules/plane-update";
import { PlaneError, request, sessionGeneration } from "./api";
import { isDemoMode } from "./demo";
import { origin, teamRoot } from "./deployment";
import { localUrl } from "./logic";
import {
  canRetry,
  parseManifest,
  retryWaitMs,
  shouldAutoCheck,
  shouldOffer,
  updatesAllowed,
  verifyApk,
  type InstalledApp,
  type MobileRelease,
} from "./update";

export type UpdateStatus =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "current" }
  | { kind: "available"; release: MobileRelease }
  | { kind: "downloading"; release: MobileRelease; received: number }
  | { kind: "verifying"; release: MobileRelease }
  | { kind: "installing"; release: MobileRelease }
  | { kind: "error"; message: string; release?: MobileRelease };

type Listener = () => void;

let status: UpdateStatus = { kind: "idle" };
let lastCheckAt: number | null = null;
let dismissedBuild: number | null = null;
let installed: InstalledApp | null = null;
let abort: AbortController | null = null;
let busy = false;
const listeners = new Set<Listener>();

const folder = () => new Directory(Paths.cache, "plane-update");
const apkFile = () => new File(folder(), "update.apk");

function emit() {
  for (const listener of listeners) listener();
}

function setStatus(next: UpdateStatus) {
  status = next;
  emit();
}

export function subscribeUpdates(listener: Listener) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function updateStatus() {
  return status;
}

export function installedVersionLabel() {
  const name = installed?.versionName || Constants.expoConfig?.version || "";
  const build =
    installed?.versionCode || Constants.platform?.ios?.buildNumber || Constants.platform?.android?.versionCode || "";
  return build ? name + " (" + build + ")" : name || "Unknown";
}

function allowed() {
  return updatesAllowed(Platform.OS, isDemoMode(), true);
}

function wait(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    const cancel = () => {
      clearTimeout(timer);
      reject(new PlaneError(0, "Update cancelled."));
    };
    if (signal.aborted) cancel();
    else signal.addEventListener("abort", cancel, { once: true });
  });
}

async function installedApp(): Promise<InstalledApp> {
  if (!PlaneUpdate) throw new PlaneError(503, "Updates are unavailable in this build.");
  const identity = await PlaneUpdate.identity();
  installed = identity;
  return identity;
}

function dropDownload() {
  try {
    const dir = folder();
    if (dir.exists) dir.delete();
  } catch {
    // Cache cleanup is best-effort after a failed or cancelled download.
  }
}

export function clearUpdates() {
  abort?.abort();
  abort = null;
  busy = false;
  lastCheckAt = null;
  dismissedBuild = null;
  installed = null;
  dropDownload();
  setStatus({ kind: "idle" });
}

export function dismissUpdate() {
  if (status.kind === "available") dismissedBuild = status.release.build;
  if (status.kind === "available" || status.kind === "error") setStatus({ kind: "idle" });
}

async function fetchManifest(signal: AbortSignal) {
  const version = sessionGeneration();
  let attempt = 0;
  while (true) {
    try {
      // eslint-disable-next-line no-await-in-loop -- Wait for the previous attempt before retrying.
      const data = await request<unknown>(teamRoot + "mobile/", { signal });
      if (version !== sessionGeneration()) throw new PlaneError(401, "Your session changed.");
      const manifest = parseManifest(data);
      if (!manifest) throw new PlaneError(502, "Plane returned an unexpected update listing.");
      return manifest.android;
    } catch (error) {
      const code = error instanceof PlaneError ? error.status : 0;
      if (!canRetry(code, attempt) || signal.aborted) throw error;
      // eslint-disable-next-line no-await-in-loop -- Wait for the previous attempt before retrying.
      await wait(retryWaitMs(attempt), signal);
      attempt++;
    }
  }
}

export async function checkForUpdates(manual = false) {
  if (!allowed() || busy) return;
  if (
    !shouldAutoCheck({
      allowed: true,
      now: Date.now(),
      lastCheckAt,
      force: manual,
    })
  )
    return;
  busy = true;
  abort = new AbortController();
  const signal = abort.signal;
  const version = sessionGeneration();
  setStatus({ kind: "checking" });
  try {
    const current = await installedApp();
    const release = await fetchManifest(signal);
    if (version !== sessionGeneration() || signal.aborted) return;
    lastCheckAt = Date.now();
    if (
      shouldOffer({
        allowed: true,
        release,
        installedBuild: current.versionCode,
        dismissedBuild,
        manual,
      }) &&
      release
    ) {
      setStatus({ kind: "available", release });
      return;
    }
    setStatus({ kind: manual ? "current" : "idle" });
  } catch (error) {
    if (signal.aborted || version !== sessionGeneration()) return;
    lastCheckAt = Date.now();
    setStatus(
      manual
        ? {
            kind: "error",
            message: error instanceof PlaneError ? error.message : "Couldn’t check for updates.",
          }
        : { kind: "idle" }
    );
  } finally {
    busy = false;
  }
}

async function downloadApk(release: MobileRelease, signal: AbortSignal, onProgress: (received: number) => void) {
  const url = localUrl(teamRoot + "mobile/android/", origin);
  if (!url) throw new PlaneError(400, "Invalid update address.");
  const version = sessionGeneration();
  let attempt = 0;
  while (true) {
    try {
      // eslint-disable-next-line no-await-in-loop -- Wait for the previous attempt before retrying.
      const response = await streamFetch(url, {
        credentials: "include",
        headers: { Accept: "application/vnd.android.package-archive", "Cache-Control": "no-store" },
        redirect: "error",
        signal,
      });
      if (version !== sessionGeneration()) throw new PlaneError(401, "Your session changed.");
      const finalUrl = localUrl(response.url || url, origin);
      if (!finalUrl) throw new PlaneError(400, "The update left this Plane site.");
      if (!response.ok) throw new PlaneError(response.status, "Couldn’t download the update.");
      const declared = Number(response.headers.get("content-length") || "");
      if (Number.isSafeInteger(declared) && declared > 0 && declared !== release.size)
        throw new PlaneError(400, "The download size does not match.");
      if (!response.body) throw new PlaneError(502, "Plane returned an empty update.");
      const dir = folder();
      dir.create({ intermediates: true, idempotent: true });
      const file = apkFile();
      if (file.exists) file.delete();
      file.create();
      const handle = file.open(FileMode.WriteOnly);
      const reader = response.body.getReader();
      let lastPercent = -1;
      let received = 0;
      try {
        while (true) {
          // eslint-disable-next-line no-await-in-loop -- Write the APK in order with bounded memory.
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          received += value.byteLength;
          if (received > release.size) throw new PlaneError(400, "The download size does not match.");
          if (signal.aborted || version !== sessionGeneration()) throw new PlaneError(401, "Your session changed.");
          // eslint-disable-next-line no-await-in-loop -- Write the APK in order with bounded memory.
          await handle.writeBytes(value);
          const percent = Math.floor((received * 100) / release.size);
          if (percent > lastPercent) {
            lastPercent = percent;
            onProgress(received);
          }
        }
      } finally {
        handle.close();
        reader.releaseLock();
      }
      if (received !== release.size) throw new PlaneError(400, "The download size does not match.");
      if (file.size !== release.size) throw new PlaneError(400, "The download size does not match.");
      return file;
    } catch (error) {
      dropDownload();
      const code = error instanceof PlaneError ? error.status : 0;
      if (!canRetry(code, attempt) || signal.aborted) throw error;
      // eslint-disable-next-line no-await-in-loop -- Wait for the previous attempt before retrying.
      await wait(retryWaitMs(attempt), signal);
      attempt++;
    }
  }
}

export async function startUpdate() {
  if (!allowed() || busy) return;
  const release = status.kind === "available" || status.kind === "error" ? status.release : undefined;
  if (!release) return;
  busy = true;
  abort = new AbortController();
  const signal = abort.signal;
  const version = sessionGeneration();
  try {
    if (!PlaneUpdate) throw new PlaneError(503, "Updates are unavailable in this build.");
    setStatus({ kind: "downloading", release, received: 0 });
    const file = await downloadApk(release, signal, (received) => {
      if (!signal.aborted) setStatus({ kind: "downloading", release, received });
    });
    if (version !== sessionGeneration() || signal.aborted) {
      dropDownload();
      return;
    }
    setStatus({ kind: "verifying", release });
    const [current, sha256, apk] = await Promise.all([
      installedApp(),
      PlaneUpdate.sha256(file.uri),
      PlaneUpdate.inspectApk(file.uri),
    ]);
    const verified = verifyApk({
      size: file.size || 0,
      sha256,
      apk,
      advertised: release,
      installed: current,
    });
    if (!verified.ok) {
      dropDownload();
      throw new PlaneError(400, verified.reason);
    }
    if (version !== sessionGeneration() || signal.aborted) return;
    if (!(await PlaneUpdate.canInstall())) {
      await PlaneUpdate.openInstallSettings();
      throw new PlaneError(403, "Allow installs from Plane, then tap Update again.");
    }
    if (version !== sessionGeneration() || signal.aborted) {
      dropDownload();
      return;
    }
    setStatus({ kind: "installing", release });
    await PlaneUpdate.install(file.uri);
    setStatus({ kind: "available", release });
  } catch (error) {
    if (signal.aborted || version !== sessionGeneration()) {
      dropDownload();
      return;
    }
    setStatus({
      kind: "error",
      message: error instanceof PlaneError ? error.message : "Couldn’t install the update.",
      release,
    });
  } finally {
    busy = false;
  }
}
