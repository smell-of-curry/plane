/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import type { DevicePushToken } from "expo-notifications";

export type PushPermission = { granted: boolean; canAskAgain?: boolean };

export type PushRegistrationIo = {
  sessionGeneration: () => number;
  getPermissions: () => Promise<PushPermission>;
  requestPermissions: () => Promise<PushPermission>;
  getNativeToken: () => Promise<DevicePushToken>;
  getExpoPushToken: (native: DevicePushToken) => Promise<string>;
  readStoredToken: () => Promise<string | null>;
  writeStoredToken: (token: string) => Promise<void>;
  clearStoredToken: () => Promise<void>;
  postDevice: (token: string, remove?: boolean) => Promise<void>;
  onStatus: (status: string) => void;
};

let deviceOp: Promise<unknown> = Promise.resolve();

export function serializeDevice<T>(op: () => Promise<T>): Promise<T> {
  const next = deviceOp.then(op, op);
  deviceOp = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

export function createPushRegistration(io: PushRegistrationIo) {
  const generation = io.sessionGeneration();
  let active = true;
  let running: Promise<void> | undefined;
  let pending: DevicePushToken | undefined;
  let lastNative: string | undefined;
  let promptNext = false;
  let prompting = false;
  const current = () => active && generation === io.sessionGeneration();

  async function run(prompt: boolean, supplied?: DevicePushToken) {
    try {
      const permissions = prompt ? await io.requestPermissions() : await io.getPermissions();
      if (!current()) return;
      if (!permissions.granted) {
        io.onStatus(permissions.canAskAgain ? "Allow alerts on this phone" : "Allow notifications in device settings");
        return;
      }
      // A native read can itself fire the listener. Always pass a token to
      // Expo so listener callbacks never start another native read.
      const native = supplied ?? (await io.getNativeToken());
      if (!current()) return;
      if (pending?.data === native.data) pending = undefined;
      lastNative = String(native.data);
      const token = await io.getExpoPushToken(native);
      if (!current()) return;
      if (!token) throw Error("Unprovisioned");
      await serializeDevice(async () => {
        if (!current()) return;
        const previous = await io.readStoredToken();
        if (!current()) return;
        if (previous && previous !== token) {
          await io.postDevice(previous, true);
          await io.clearStoredToken();
        }
        if (!current()) return;
        await io.postDevice(token);
        // Logout and opt-out run on this queue, so they can remove even a
        // token whose POST finished while the user was leaving.
        await io.writeStoredToken(token);
      });
      if (current()) io.onStatus("Connected to this phone");
    } catch {
      lastNative = undefined;
      if (current()) io.onStatus("Push unavailable on this phone. Tap to retry.");
    }
  }

  function register(prompt = false, supplied?: DevicePushToken): Promise<void> {
    if (!current()) return Promise.resolve();
    if (supplied && supplied.data === lastNative && !pending) return running ?? Promise.resolve();
    if (supplied) pending = supplied;
    if (prompt && !prompting) promptNext = true;
    if (!running) {
      running = Promise.resolve().then(async () => {
        do {
          const native = pending;
          pending = undefined;
          prompting = promptNext;
          promptNext = false;
          if (current()) await run(prompting, native);
          prompting = false;
        } while (current() && (pending || promptNext));
        running = undefined;
      });
    }
    return running;
  }

  return { register, dispose: () => { active = false; } };
}
