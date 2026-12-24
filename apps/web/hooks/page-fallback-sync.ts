/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

// Compare full Yjs updates, including deletes. Matching state vectors alone
// cannot tell whether the local editor deleted content.
export function needsPageWrite(remote: Uint8Array, merged: Uint8Array) {
  return remote.length !== merged.length || merged.some((byte, index) => byte !== remote[index]);
}

// A save can be requested by the timer, Ctrl+S, or a connection change.
// Never let an older PATCH finish after a newer one. Keep one trailing pass
// so a manual save during a pending write still includes the latest edits.
export function pageSyncQueue() {
  let running = false;
  let pending: (() => Promise<void>) | undefined;
  return async (save: () => Promise<void>) => {
    pending = save;
    if (running) return;
    running = true;
    try {
      while (pending) {
        const next = pending;
        pending = undefined;
        await next();
      }
    } finally {
      running = false;
    }
  };
}
