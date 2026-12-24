/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { fetch as streamFetch } from "expo/fetch";
import * as SecureStore from "expo-secure-store";
import { origin, slug, teamRoot } from "./deployment";
import type { Message, Outgoing, PendingFile, Room, Team } from "./contracts";
import { lineEvent, localUrl } from "./logic";
import { demoFixture, demoReply, isDemoMode } from "./demo";

export class PlaneError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
export const denied = (error: unknown) => error instanceof PlaneError && [401, 403, 404].includes(error.status);
export const failure = (error: unknown) =>
  error instanceof PlaneError ? error.message : "Plane couldn’t connect. Check your connection and try again.";

let generation = 0;
let sessionCsrf = "";
export const sessionGeneration = () => generation;
export function endClientSession() {
  generation++;
  sessionCsrf = "";
}

function errorMessage(data: unknown, status: number) {
  if (status === 401) return "Sign in again to continue.";
  if (status === 403) return "Your account doesn’t have access to this action.";
  if (status === 404) return "This is no longer available.";
  if (status === 429) return "Too many requests. Try again in a minute.";
  if (status >= 500) return "Plane is temporarily unavailable. Try again shortly.";
  if (data && typeof data === "object") {
    const errors = data as { detail?: unknown; error?: unknown; name?: unknown[] };
    const detail = errors.detail || errors.error || errors.name?.[0];
    if (typeof detail === "string" && detail.length < 250 && !detail.includes("<")) return detail;
  }
  if (status === 409) return "This changed on another device. Refresh before trying again.";
  return "Plane couldn’t save that change. Check the details and try again.";
}

type RequestOptions = { method?: "POST" | "PATCH" | "GET" | "DELETE"; body?: object; signal?: AbortSignal; form?: boolean };
export async function request<T>(path: string, { method, body, signal, form }: RequestOptions = {}): Promise<T> {
  if (isDemoMode()) {
    if (!body && (method || "GET") === "GET") {
      const fixture = demoFixture<T>(path);
      if (fixture !== undefined) return fixture;
    }
    if (body && path.startsWith(teamRoot) && ("read" in body || "typing" in body || "seen" in body)) return {} as T;
    const match = path.match(/rooms\/([^/]+)\/messages\/$/);
    const text = body && "text" in body ? String((body as { text: string }).text ?? "").trim() : "";
    if (match && text) return demoReply(match[1], text) as T;
    throw new PlaneError(403, "This action is unavailable in the local demo. No changes were sent.");
  }
  const version = generation;
  const url = localUrl(path, origin);
  if (!url || !path.startsWith("/")) throw new PlaneError(400, "Invalid workspace path.");
  const multipart = body instanceof FormData;
  const controller = new AbortController();
  const cancel = () => controller.abort();
  if (signal?.aborted) cancel();
  signal?.addEventListener("abort", cancel);
  const timeout = setTimeout(cancel, multipart ? 120_000 : 20_000);
  try {
    const headers: Record<string, string> = { Accept: "application/json", "Cache-Control": "no-store" };
    if (body || method === "DELETE") {
      headers.Origin = origin;
      headers.Referer = origin + "/";
      if (sessionCsrf) headers["X-CSRFToken"] = sessionCsrf;
      if (!multipart) headers["Content-Type"] = form ? "application/x-www-form-urlencoded" : "application/json";
    }
    // The native cookie store owns HttpOnly Plane cookies on both platforms.
    const response = await fetch(url, {
      method: method || (body ? "POST" : "GET"),
      headers,
      credentials: "include",
      signal: controller.signal,
      body: multipart
        ? body
        : form
          ? new URLSearchParams(body as Record<string, string>).toString()
          : body
            ? JSON.stringify(body)
            : undefined,
    });
    if (version !== generation) throw new PlaneError(401, "Your session changed.");
    const type = response.headers.get("content-type") || "";
    const json = type.includes("json");
    const data = json ? await response.json() : undefined;
    if (version !== generation) throw new PlaneError(401, "Your session changed.");
    if (!response.ok) throw new PlaneError(response.status, errorMessage(data, response.status));
    if (!json && !form && response.status !== 204) throw new PlaneError(502, "Plane returned an unexpected page.");
    return data as T;
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", cancel);
  }
}

async function csrf() {
  const result = await request<{ csrf_token: string }>("/auth/get-csrf-token/");
  if (!result.csrf_token) throw new PlaneError(400, "Couldn’t start a secure sign-in.");
  sessionCsrf = result.csrf_token;
  return result.csrf_token;
}

export async function checkEmail(email: string) {
  const info = await request<{ existing: boolean; status: string }>("/auth/email-check/", { body: { email } });
  if (!info.existing) throw new PlaneError(400, "Use the email address on your existing Plane account.");
  if (info.status === "MAGIC_CODE") await sendCode(email);
  return info.status === "MAGIC_CODE" ? "code" : "password";
}
export const sendCode = (email: string) => request("/auth/magic-generate/", { body: { email } });
export const pendingLogoutKey = "plane.logout";
export async function signOut() {
  const csrfmiddlewaretoken = await csrf();
  await request("/auth/sign-out/", { body: { csrfmiddlewaretoken }, form: true });
  try {
    await request("/api/users/me/");
  } catch (error) {
    if (error instanceof PlaneError && [401, 403].includes(error.status)) {
      await SecureStore.deleteItemAsync(pendingLogoutKey);
      return;
    }
    throw error;
  }
  throw new PlaneError(503, "Sign out is waiting for Plane. Retry when you’re connected.");
}

export async function teamIndex(signal?: AbortSignal): Promise<Team | null> {
  if (await SecureStore.getItemAsync(pendingLogoutKey)) {
    await signOut();
    return null;
  }
  try {
    const data = await request<Team>(teamRoot + "index/", { signal });
    if (!data.me || !Array.isArray(data.rooms) || !Array.isArray(data.people))
      throw new PlaneError(503, "Team features are unavailable.");
    if (!sessionCsrf) await csrf();
    return data;
  } catch (error) {
    if (error instanceof PlaneError && [401, 403].includes(error.status)) return null;
    throw error;
  }
}
export async function signIn(email: string, credential: string, mode: "code" | "password") {
  const csrfmiddlewaretoken = await csrf();
  await request(mode === "code" ? "/auth/magic-sign-in/" : "/auth/sign-in/", {
    form: true,
    body: { email, [mode]: credential, csrfmiddlewaretoken, next_path: "/api/users/me/" },
  });
  sessionCsrf = "";
  let user;
  try {
    user = await request<{ id: string; email: string }>("/api/users/me/");
  } catch (error) {
    if (!denied(error)) throw error;
    throw new PlaneError(
      400,
      mode === "code" ? "Check your sign-in code or request a new one." : "Check your email address and password."
    );
  }
  if (user.email?.toLowerCase() !== email.toLowerCase()) {
    await signOut();
    throw new PlaneError(400, "Sign in with the account you selected.");
  }
  const team = await teamIndex();
  if (!team || team.me !== user.id) {
    await signOut();
    throw new PlaneError(403, "This account has no access to the selected workspace.");
  }
  return team;
}

export const teamPost = <T>(path: string, body: object) => request<T>(teamRoot + path, { body });
export const ensureRoom = (params: {
  kind: Room["kind"];
  project_id?: string;
  issue_id?: string;
  members?: string[];
  name?: string;
}) => teamPost<Room>("rooms/", params);
export function appendFile(data: FormData, field: string, file: PendingFile) {
  if (!file.uri.startsWith("file://") && !file.uri.startsWith("content://"))
    throw new PlaneError(400, "Choose a local file.");
  data.append(field, { uri: file.uri, type: file.type, name: file.name } as unknown as Blob);
}
export async function sendMessage(room: string, draft: Outgoing) {
  const { files, ...json } = draft;
  const path = "rooms/" + room + "/messages/";
  if (!files.length) return teamPost<Message>(path, json);
  const data = new FormData();
  for (const [key, value] of Object.entries(json)) {
    if (value == null) continue;
    for (const entry of Array.isArray(value) ? value : [value]) data.append(key, String(entry));
  }
  for (const file of files) appendFile(data, "files", file);
  return teamPost<Message>(path, data);
}

export async function listen(signal: AbortSignal, change: () => void, heartbeat: () => void) {
  const response = await streamFetch(origin + "/live/team/" + slug + "/events", {
    credentials: "include",
    headers: { Accept: "text/event-stream" },
    signal,
  });
  if (!response.ok || !response.body || !response.headers.get("content-type")?.includes("text/event-stream")) {
    throw new PlaneError(response.status, "Live connection unavailable.");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  try {
    while (!signal.aborted) {
      // Each partial event depends on the previous chunk.
      // eslint-disable-next-line no-await-in-loop
      const { done, value } = await reader.read();
      if (done || signal.aborted) break;
      // The service sends a comment every 15s, including on a quiet workspace.
      heartbeat();
      const result = lineEvent(pending + decoder.decode(value, { stream: true }));
      pending = result.rest;
      if (result.refresh && !signal.aborted) change();
    }
  } finally {
    reader.releaseLock();
  }
}
