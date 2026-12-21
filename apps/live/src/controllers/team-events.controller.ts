/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import type { Request, Response } from "express";
import { Controller, Get } from "@plane/decorators";
import { openTeamEventStream } from "@/lib/team-events";

@Controller("/team")
export class TeamEventsController {
  @Get("/:slug/events")
  async streamEvents(req: Request, res: Response) {
    await openTeamEventStream(req, res);
  }
}
