/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import type { RequestHandler } from "express";
import expressWinston from "express-winston";
import { transports } from "winston";
import { loggerConfig } from "./config";

export const loggerMiddleware: RequestHandler = expressWinston.logger({
  ...loggerConfig,
  transports: [new transports.Console()],
  // Session cookies, service authentication and collaboration query strings are private.
  requestWhitelist: ["method", "httpVersion"],
  responseWhitelist: ["statusCode"],
  msg: "{{req.method}} {{req.path}} {{res.statusCode}} {{res.responseTime}}ms",
  expressFormat: false,
  // never write credentials into the logs
  headerBlacklist: ["cookie", "authorization", "x-api-key", "live-server-secret-key"],
});
