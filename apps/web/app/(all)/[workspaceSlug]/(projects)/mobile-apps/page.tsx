/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { workspaceParams } from "@plane/utils";
import { PageHead } from "@/components/core/page-title";
import { MobileAppsPage } from "@/components/workspace/mobile-apps/page";
import type { Route } from "./+types/page";

export default function WorkspaceMobileApps({ params }: Route.ComponentProps) {
  const workspaceSlug = workspaceParams(params).workspaceSlug;
  return (
    <>
      <PageHead title="Mobile apps" />
      <MobileAppsPage workspaceSlug={workspaceSlug} />
    </>
  );
}
