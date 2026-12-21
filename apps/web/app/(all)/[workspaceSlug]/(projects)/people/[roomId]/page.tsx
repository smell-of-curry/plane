/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { workspaceParams } from "@plane/utils";

import { TeamPage } from "@/components/team/page";
import { PageHead } from "@/components/core/page-title";
import type { Route } from "./+types/page";

export default function PeopleRoomPage({ params }: Route.ComponentProps) {
  return (
    <>
      <PageHead title="People" />
      <TeamPage workspaceSlug={workspaceParams(params).workspaceSlug} roomId={params.roomId} />
    </>
  );
}
