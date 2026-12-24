/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { registerController } from "@plane/decorators";

const CHANNEL = "team:ws:authorized";
const COOKIE = "session-id=good";
const SECRET_PAYLOAD = "do-not-forward-this-payload";

const api = vi.hoisted(() => ({
  port: 0,
  lastCookie: "" as string | undefined,
  lastUrl: "",
  lastAuthorization: "" as string | undefined,
  status: 200,
  body: { channel: "team:ws:authorized" } as Record<string, unknown>,
}));

const redis = vi.hoisted(() => ({
  subscriber: null as FakeSubscriber | null,
  duplicateCalls: 0,
}));

class FakeSubscriber extends EventEmitter {
  status = "ready";
  subscribe = vi.fn(async () => 1);
  unsubscribe = vi.fn(async () => 0);
  quit = vi.fn(async () => "OK");
  disconnect = vi.fn();
}

vi.mock("@/env", () => ({
  env: {
    get API_BASE_URL() {
      return `http://127.0.0.1:${api.port}`;
    },
  },
}));

vi.mock("@/redis", () => ({
  redisManager: {
    duplicateSubscriber: () => {
      redis.duplicateCalls += 1;
      redis.subscriber = new FakeSubscriber();
      return redis.subscriber;
    },
  },
}));

const logger = vi.hoisted(() => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn() }));
vi.mock("@plane/logger", () => ({ logger }));

const { TeamEventsController } = await import("@/controllers/team-events.controller");
const { closeAllTeamEventStreams, teamEventConfig } = await import("@/lib/team-events");

let apiServer: Server;
let liveServer: Server;
let liveUrl: string;
const defaultConfig = { ...teamEventConfig };

beforeAll(async () => {
  apiServer = createServer((req, res) => {
    api.lastCookie = req.headers.cookie;
    api.lastAuthorization = req.headers.authorization;
    api.lastUrl = req.url ?? "";
    res.setHeader("Content-Type", "application/json");
    res.statusCode = api.status;
    res.end(JSON.stringify(api.body));
  });
  await new Promise<void>((resolve) => apiServer.listen(0, "127.0.0.1", resolve));
  api.port = (apiServer.address() as AddressInfo).port;

  const app = express();
  const router = express.Router();
  registerController(router, TeamEventsController);
  app.use("/live", router);
  liveServer = app.listen(0);
  await new Promise((resolve) => liveServer.once("listening", resolve));
  liveUrl = `http://127.0.0.1:${(liveServer.address() as AddressInfo).port}/live`;
});

afterAll(async () => {
  closeAllTeamEventStreams();
  await new Promise((resolve) => liveServer.close(resolve));
  await new Promise((resolve) => apiServer.close(resolve));
});

beforeEach(() => {
  api.lastCookie = undefined;
  api.lastAuthorization = undefined;
  api.lastUrl = "";
  api.status = 200;
  api.body = { channel: CHANNEL };
  redis.subscriber = null;
  redis.duplicateCalls = 0;
  logger.error.mockReset();
  Object.assign(teamEventConfig, defaultConfig);
});

afterEach(() => {
  closeAllTeamEventStreams();
  Object.assign(teamEventConfig, defaultConfig);
});

const openStream = (slug: string, headers: Record<string, string> = {}, signal?: AbortSignal, query = "") =>
  fetch(`${liveUrl}/team/${slug}/events${query}`, {
    headers: { Accept: "text/event-stream", ...headers },
    signal,
  });

async function readUntil(response: Response, predicate: (text: string) => boolean, timeoutMs = 1000): Promise<string> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const remaining = Math.max(1, deadline - Date.now());
    const chunk = await Promise.race([
      reader.read(),
      new Promise<{ done: true; value: undefined }>((resolve) =>
        setTimeout(() => resolve({ done: true, value: undefined }), remaining)
      ),
    ]);
    if (chunk.value) text += decoder.decode(chunk.value, { stream: true });
    if (predicate(text) || chunk.done) break;
  }
  reader.releaseLock();
  return text;
}

const loggedText = () => JSON.stringify(logger.error.mock.calls);

describe("GET /live/team/:slug/events", () => {
  it("refuses a request without a session cookie and does not ask the API", async () => {
    const response = await openStream("acme");
    expect(response.status).toBe(401);
    expect(api.lastUrl).toBe("");
    expect(redis.duplicateCalls).toBe(0);
  });

  it("forwards only the session cookie to the configured team stream API", async () => {
    const abort = new AbortController();
    const response = await openStream("acme", { Cookie: COOKIE, Authorization: "Bearer stolen" }, abort.signal);

    expect(response.status).toBe(200);
    expect(api.lastUrl).toBe("/api/workspaces/acme/team/stream/");
    expect(api.lastCookie).toBe(COOKIE);
    expect(api.lastAuthorization).toBeUndefined();
    abort.abort();
  });

  it("opens an ordinary message stream and never forwards Redis payload", async () => {
    const abort = new AbortController();
    const response = await openStream("acme", { Cookie: COOKIE }, abort.signal);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(response.headers.get("cache-control")).toContain("no-transform");
    expect(response.headers.get("x-accel-buffering")).toBe("no");
    expect(redis.subscriber?.subscribe).toHaveBeenCalledWith(CHANNEL);

    redis.subscriber?.emit("message", CHANNEL, SECRET_PAYLOAD);
    const body = await readUntil(response, (text) => text.includes("data: team:refresh"));

    expect(body).toContain("data: team:refresh\n\n");
    expect(body).not.toContain(SECRET_PAYLOAD);
    expect(body).not.toContain(CHANNEL);
    abort.abort();
  });

  it.each(["team:typing", "team:read", "team:chat"])("keeps old clients on team:refresh for %s", async (payload) => {
    const abort = new AbortController();
    const response = await openStream("acme", { Cookie: COOKIE }, abort.signal);
    redis.subscriber?.emit("message", CHANNEL, payload);
    const body = await readUntil(response, (text) => text.includes("data: team:refresh"));

    expect(body).toContain("data: team:refresh\n\n");
    expect(body).not.toContain(`data: ${payload}`);
    abort.abort();
  });

  it.each(["team:typing", "team:read", "team:chat"])("forwards exact allowlisted %s only when signals=1", async (payload) => {
    const abort = new AbortController();
    const response = await openStream("acme", { Cookie: COOKIE }, abort.signal, "?signals=1");
    await readUntil(response, (text) => text.includes(": connected"));

    redis.subscriber?.emit("message", CHANNEL, payload);
    const body = await readUntil(response, (text) => text.includes(`data: ${payload}`));

    expect(body).toContain(`data: ${payload}\n\n`);
    expect(body).not.toContain("data: team:refresh");
    expect(body).not.toContain(CHANNEL);
    abort.abort();
  });

  it("does not forward arbitrary payloads or IDs on a signals=1 connection", async () => {
    const abort = new AbortController();
    const response = await openStream("acme", { Cookie: COOKIE }, abort.signal, "?signals=1");
    await readUntil(response, (text) => text.includes(": connected"));

    const rejected = [
      SECRET_PAYLOAD,
      "team:typing:user-123",
      "team:read:issue-9",
      JSON.stringify({ type: "team:typing", userId: "user-123" }),
      "team:refresh",
    ];
    let body = "";
    for (const payload of rejected) {
      redis.subscriber?.emit("message", CHANNEL, payload);
      // Each payload must produce its own frame before the next is emitted.
      // oxlint-disable-next-line no-await-in-loop
      body += await readUntil(response, (text) => text.includes("data: team:refresh"));
    }

    expect(body).toContain("data: team:refresh\n\n");
    expect(body).not.toContain(SECRET_PAYLOAD);
    expect(body).not.toContain("user-123");
    expect(body).not.toContain("issue-9");
    expect(body).not.toContain("data: team:typing");
    expect(body).not.toContain("data: team:read");
    expect(body).not.toContain(CHANNEL);
    abort.abort();
  });

  it.each(["?signals=0", "?signals=true", "?signals=1&signals=1", "?signals="])(
    "ignores non-exact opt-in %s",
    async (query) => {
      const abort = new AbortController();
      const response = await openStream("acme", { Cookie: COOKIE }, abort.signal, query);
      redis.subscriber?.emit("message", CHANNEL, "team:typing");
      const body = await readUntil(response, (text) => text.includes("data: team:refresh"));

      expect(body).toContain("data: team:refresh\n\n");
      expect(body).not.toContain("data: team:typing");
      abort.abort();
    }
  );

  it("sends a keepalive comment", async () => {
    teamEventConfig.keepaliveMs = 20;
    const abort = new AbortController();
    const response = await openStream("acme", { Cookie: COOKIE }, abort.signal);
    const body = await readUntil(response, (text) => text.includes(": keepalive"));
    expect(body).toContain(": keepalive\n\n");
    abort.abort();
  });

  it("signals a refresh after the Redis subscriber reconnects", async () => {
    const abort = new AbortController();
    const response = await openStream("acme", { Cookie: COOKIE }, abort.signal);
    await readUntil(response, (text) => text.includes(": connected"));
    redis.subscriber?.emit("ready");
    const body = await readUntil(response, (text) => text.includes("data: team:refresh"));
    expect(body).toContain("data: team:refresh\n\n");
    abort.abort();
  });

  it("keeps reconnect recovery on team:refresh for signals=1 connections", async () => {
    const abort = new AbortController();
    const response = await openStream("acme", { Cookie: COOKIE }, abort.signal, "?signals=1");
    const connected = await readUntil(response, (text) => text.includes(": connected"));
    expect(connected).not.toContain("data: team:refresh");
    expect(connected).not.toContain("data: team:typing");
    expect(connected).not.toContain("data: team:read");

    redis.subscriber?.emit("ready");
    const body = await readUntil(response, (text) => text.includes("data: team:refresh"));
    expect(body).toContain("data: team:refresh\n\n");
    expect(body).not.toContain("data: team:typing");
    expect(body).not.toContain("data: team:read");
    abort.abort();
  });

  it("unsubscribes and quits the duplicate subscriber when the client disconnects", async () => {
    const abort = new AbortController();
    const response = await openStream("acme", { Cookie: COOKIE }, abort.signal);
    expect(response.status).toBe(200);
    const subscriber = redis.subscriber;
    abort.abort();
    await vi.waitFor(() => {
      expect(subscriber?.unsubscribe).toHaveBeenCalledWith(CHANNEL);
      expect(subscriber?.quit).toHaveBeenCalled();
    });
  });

  it("closes the stream when the auth recheck loses the channel", async () => {
    teamEventConfig.authRecheckMs = 20;
    const abort = new AbortController();
    const response = await openStream("acme", { Cookie: COOKIE }, abort.signal);
    expect(response.status).toBe(200);
    api.status = 403;
    api.body = { detail: "denied" };
    await vi.waitFor(() => {
      expect(redis.subscriber?.quit).toHaveBeenCalled();
    });
    abort.abort();
  });

  it("bounds concurrent connections for one session", async () => {
    teamEventConfig.maxConnectionsPerSession = 1;
    const abort = new AbortController();
    const first = await openStream("acme", { Cookie: COOKIE }, abort.signal);
    expect(first.status).toBe(200);
    const second = await openStream("acme", { Cookie: COOKIE });
    expect(second.status).toBe(503);
    abort.abort();
  });

  it.each([
    [401, 401],
    [403, 403],
    [404, 404],
  ])("maps an API %s to %s and does not subscribe", async (apiStatus, expected) => {
    api.status = apiStatus;
    api.body = { detail: "no" };
    const response = await openStream("acme", { Cookie: COOKIE });
    expect(response.status).toBe(expected);
    expect(redis.duplicateCalls).toBe(0);
  });

  it("does not put cookies, channels, or payloads in logs", async () => {
    api.status = 500;
    api.body = { detail: COOKIE };
    await openStream("acme", { Cookie: COOKIE });
    expect(loggedText()).not.toContain(COOKIE);
    expect(loggedText()).not.toContain(CHANNEL);
    expect(loggedText()).not.toContain(SECRET_PAYLOAD);
  });
});
