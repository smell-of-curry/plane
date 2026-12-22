/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import * as Crypto from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import type { LocalDraft, Outgoing } from "./contracts";
import { slug } from "./deployment";
import { finishSend, hasDraft, isId } from "./logic";

// Keychain entries may be limited to 2 KB. Store a small index, then replace the pointer only
// after writing a complete new version. Queue writes so a slow save can never restore a sent draft.
const options = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
let sequence: Promise<unknown> = Promise.resolve();
function enqueue<T>(run: () => Promise<T>) {
  const work = sequence.then(run, run);
  sequence = work.catch(() => undefined);
  return work;
}
const key = (me: string, room: string) => ["plane", slug, me, room].join(".");
const registry = "plane.draftRegistry";
type Pointer = { version: string; size: number };
async function pointer(id: string): Promise<Pointer | undefined> {
  const raw = await SecureStore.getItemAsync(id);
  if (!raw) return;
  const stored = JSON.parse(raw) as Pointer;
  if (isId(stored.version) && Number.isInteger(stored.size) && stored.size > 0 && stored.size <= 160) return stored;
}
function readList() {
  return SecureStore.getItemAsync(registry).then((raw) => (raw ? raw.split("|") : []));
}
async function clearParts(ref?: Pointer) {
  if (!ref) return;
  // Keep keychain access sequential, including for long drafts with many parts.
  // eslint-disable-next-line no-await-in-loop
  for (let i = 0; i < ref.size; i++) await SecureStore.deleteItemAsync("plane.chunk." + ref.version + "." + i);
}
async function remove(id: string) {
  const ref = await pointer(id);
  await SecureStore.deleteItemAsync(id);
  await clearParts(ref);
}
export function forgetDrafts(me?: string, rooms?: string[]) {
  return enqueue(async () => {
    const saved = await readList();
    const allowed = new Set((rooms ?? []).map((r) => key(me || "", r)));
    for (const id of saved) if (!allowed.has(id)) await remove(id);
    await SecureStore.setItemAsync(registry, saved.filter((id) => allowed.has(id)).join("|"), options);
  });
}
async function writeDraft(me: string, room: string, draft: LocalDraft | null) {
  const id = key(me, room);
  const list = await readList();
  if (!draft || (!draft.unsent && !hasDraft(draft))) {
    await remove(id);
    if (list.includes(id)) await SecureStore.setItemAsync(registry, list.filter((k) => k !== id).join("|"), options);
    return;
  }
  const old = await pointer(id);
  if (!list.includes(id)) await SecureStore.setItemAsync(registry, [...list, id].join("|"), options);
  const version = Crypto.randomUUID();
  const chunks = JSON.stringify(draft).match(/[\s\S]{1,450}/gu) || [];
  if (chunks.length > 160) throw Error("Draft too large.");
  for (const [i, chunk] of chunks.entries())
    // eslint-disable-next-line no-await-in-loop
    await SecureStore.setItemAsync("plane.chunk." + version + "." + i, chunk, options);
  await SecureStore.setItemAsync(id, JSON.stringify({ version, size: chunks.length }), options);
  await clearParts(old);
}
async function readDraft(me: string, room: string): Promise<LocalDraft | undefined> {
  const ref = await pointer(key(me, room));
  if (!ref) return;
  let raw = "";
  for (let i = 0; i < ref.size; i++) {
    // eslint-disable-next-line no-await-in-loop
    const chunk = await SecureStore.getItemAsync("plane.chunk." + ref.version + "." + i);
    if (!chunk) return;
    raw += chunk;
  }
  const result = JSON.parse(raw) as LocalDraft;
  const valid = (item: Outgoing) =>
    isId(item.client_id) &&
    typeof item.text === "string" &&
    Array.isArray(item.files) &&
    item.files.every((f) => typeof f?.uri === "string" && f.uri.startsWith("file://"));
  if (valid(result) && (!result.unsent || valid(result.unsent))) return result;
}
export function saveDraft(me: string, room: string, draft: LocalDraft | null) {
  return enqueue(() => writeDraft(me, room, draft));
}
export function loadDraft(me: string, room: string) {
  return enqueue(() => readDraft(me, room));
}

// A response can arrive after leaving a room, even while another instance of
// the composer is restoring it. Only clear the matching delivery, never the
// text entered after it. Serialize this read and write with draft saves.
const confirmations = new Set<(id: string) => void>();
export function onConfirmation(listener: (id: string) => void) {
  confirmations.add(listener);
  return () => confirmations.delete(listener);
}
export function confirmClosedDraft(me: string, room: string, id: string) {
  return enqueue(async () => {
    const draft = await readDraft(me, room);
    if (draft?.unsent?.client_id === id) await writeDraft(me, room, finishSend(draft, true));
    for (const listener of confirmations) listener(id);
  });
}
export const emptyDraft = (): Outgoing => ({ client_id: Crypto.randomUUID(), text: "", files: [], mentions: [] });
