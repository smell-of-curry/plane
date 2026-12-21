/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { createHash } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import type { Request, Response } from "express";
import type { Redis } from "ioredis";
import { logger } from "@plane/logger";
import { AppError } from "@/lib/errors";
import { waitForRedisReady } from "@/lib/wait-for-redis";
import { redisManager } from "@/redis";
import { isWorkspaceSlug, TeamStreamService } from "@/services/team-stream.service";

export const TEAM_REFRESH_EVENT = "team:refresh";

// ponytail: process-local counters; a second live replica needs a shared limiter.
export const teamEventConfig = {
  keepaliveMs: 15_000,
  authRecheckMs: 30_000,
  maxConnections: 500,
  maxConnectionsPerSession: 6,
};

type ActiveStream = { close: () => void };

const activeStreams = new Set<ActiveStream>();
const connectionsBySession = new Map<string, number>();
let activeConnections = 0;

const sessionKey = (cookie: string) => createHash("sha256").update(cookie).digest("hex");

const headerValue = (value: string | string[] | undefined): string =>
  Array.isArray(value) ? value.join(",") : (value ?? "");

/** Compression runs before the route sets Content-Type, so skip on Accept or path. */
export function isTeamEventStreamRequest(req: {
  headers: IncomingHttpHeaders;
  path?: string;
  originalUrl?: string;
}): boolean {
  if (headerValue(req.headers.accept).includes("text/event-stream")) return true;
  const path = (req.path ?? req.originalUrl ?? "").split("?")[0] ?? "";
  return /(?:^|\/)team\/[^/]+\/events\/?$/.test(path);
}

export function closeAllTeamEventStreams(): void {
  for (const stream of [...activeStreams]) stream.close();
}

const writeChunk = (res: Response, chunk: string) => {
  if (res.writableEnded) return;
  res.write(chunk);
  (res as Response & { flush?: () => void }).flush?.();
};

const sendRefresh = (res: Response) => writeChunk(res, `data: ${TEAM_REFRESH_EVENT}\n\n`);

const jsonError = (res: Response, status: number, error: string, code: string) => {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.status(status).json({ error, code });
};

const statusFromAuthError = (error: unknown): { status: number; error: string; code: string } => {
  const { statusCode, code } = new AppError(error);
  if (statusCode === 400 || code === "INVALID_WORKSPACE_SLUG") {
    return { status: 400, error: "Invalid workspace", code: "INVALID_WORKSPACE_SLUG" };
  }
  if (statusCode === 401) return { status: 401, error: "Authentication required", code: "INVALID_CREDENTIALS" };
  if (statusCode === 403)
    return { status: 403, error: "You do not have access to this workspace", code: "WORKSPACE_ACCESS_DENIED" };
  if (statusCode === 404) return { status: 404, error: "Not found", code: "TEAM_STREAM_NOT_FOUND" };
  if (statusCode === 503 || code === "REDIS_UNAVAILABLE") {
    return { status: 503, error: "Team stream unavailable", code: "REDIS_UNAVAILABLE" };
  }
  return { status: 502, error: "Team stream unavailable", code: "TEAM_STREAM_UNAVAILABLE" };
};

const reserveConnection = (cookie: string): boolean => {
  const key = sessionKey(cookie);
  const sessionCount = connectionsBySession.get(key) ?? 0;
  if (activeConnections >= teamEventConfig.maxConnections || sessionCount >= teamEventConfig.maxConnectionsPerSession) {
    return false;
  }
  activeConnections += 1;
  connectionsBySession.set(key, sessionCount + 1);
  return true;
};

const releaseConnection = (cookie: string) => {
  const key = sessionKey(cookie);
  const sessionCount = connectionsBySession.get(key) ?? 0;
  if (sessionCount <= 1) connectionsBySession.delete(key);
  else connectionsBySession.set(key, sessionCount - 1);
  activeConnections = Math.max(0, activeConnections - 1);
};

async function openSubscriber(channel: string): Promise<Redis> {
  const subscriber = redisManager.duplicateSubscriber();
  if (!subscriber) {
    throw new AppError("Redis unavailable", { statusCode: 503, code: "REDIS_UNAVAILABLE" });
  }
  subscriber.on("error", () => {
    logger.error("TEAM_EVENTS: subscriber error");
  });
  try {
    await waitForRedisReady(subscriber);
    await subscriber.subscribe(channel);
    return subscriber;
  } catch {
    subscriber.disconnect();
    throw new AppError("Redis unavailable", { statusCode: 503, code: "REDIS_UNAVAILABLE" });
  }
}

async function quitSubscriber(subscriber: Redis, channel: string): Promise<void> {
  try {
    await subscriber.unsubscribe(channel);
  } catch {
    // The socket may already be gone; quit still has to run.
  }
  try {
    await subscriber.quit();
  } catch {
    subscriber.disconnect();
  }
}

export async function openTeamEventStream(req: Request, res: Response): Promise<void> {
  const cookie = typeof req.headers.cookie === "string" ? req.headers.cookie : "";
  const slugParam = req.params.slug;
  const workspaceSlug = typeof slugParam === "string" ? slugParam : "";

  if (!cookie) {
    jsonError(res, 401, "Authentication required", "INVALID_CREDENTIALS");
    return;
  }
  if (!isWorkspaceSlug(workspaceSlug)) {
    jsonError(res, 400, "Invalid workspace", "INVALID_WORKSPACE_SLUG");
    return;
  }
  if (!reserveConnection(cookie)) {
    jsonError(res, 503, "Too many team event connections", "TEAM_STREAM_LIMIT");
    return;
  }

  let reserved = true;
  let subscriber: Redis | undefined;
  let channel = "";
  let closed = false;
  let keepalive: ReturnType<typeof setInterval> | undefined;
  let recheck: ReturnType<typeof setInterval> | undefined;
  let sawReady = false;

  const close = () => {
    if (closed) return;
    closed = true;
    if (keepalive) clearInterval(keepalive);
    if (recheck) clearInterval(recheck);
    activeStreams.delete(handle);
    if (reserved) {
      releaseConnection(cookie);
      reserved = false;
    }
    if (subscriber) {
      const current = subscriber;
      subscriber = undefined;
      void quitSubscriber(current, channel);
    }
    // JSON errors still need the socket; only an already-started SSE body is ended here.
    if (res.headersSent && !res.writableEnded) res.end();
  };
  const handle: ActiveStream = { close };
  activeStreams.add(handle);
  req.on("close", close);
  res.on("close", close);

  try {
    const teamStream = new TeamStreamService();
    channel = await teamStream.getAuthorizedChannel(cookie, workspaceSlug);
    if (closed) return;

    subscriber = await openSubscriber(channel);
    if (closed) {
      void quitSubscriber(subscriber, channel);
      subscriber = undefined;
      return;
    }

    req.socket.setTimeout(0);
    req.socket.setNoDelay(true);
    res.status(200);
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders();
    writeChunk(res, "retry: 3000\n\n");
    writeChunk(res, ": connected\n\n");

    subscriber.on("message", (receivedChannel: string) => {
      if (closed || receivedChannel !== channel) return;
      // Content-free: never copy the Redis payload onto the EventSource.
      sendRefresh(res);
    });
    subscriber.on("ready", () => {
      if (closed) return;
      if (!sawReady) {
        sawReady = true;
        return;
      }
      // Pub/sub drops messages while the subscriber is down; tell the client to refetch.
      sendRefresh(res);
    });
    subscriber.on("end", close);
    sawReady = subscriber.status === "ready";

    keepalive = setInterval(() => {
      if (!closed) writeChunk(res, ": keepalive\n\n");
    }, teamEventConfig.keepaliveMs);

    recheck = setInterval(() => {
      void teamStream
        .getAuthorizedChannel(cookie, workspaceSlug)
        .then((nextChannel) => {
          if (!closed && nextChannel !== channel) close();
        })
        .catch(() => {
          if (!closed) {
            logger.error("TEAM_EVENTS: auth recheck failed");
            close();
          }
        });
    }, teamEventConfig.authRecheckMs);
  } catch (error) {
    const mapped = statusFromAuthError(error);
    if (mapped.status >= 500) logger.error("TEAM_EVENTS: stream setup failed");
    close();
    jsonError(res, mapped.status, mapped.error, mapped.code);
  }
}
