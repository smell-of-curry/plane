/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { observer } from "mobx-react";
import { Outlet } from "react-router";
import { useParams } from "@/app/compat/workspace-router";
import { EUserPermissions, EUserPermissionsLevel } from "@plane/constants";
import { useUserPermissions } from "@/hooks/store/user";
import { LiveWorkspace } from "@/components/team-nav/use-team-index";
import { TeamLive } from "@/components/team-nav/live";
import { TeamNotificationEffects } from "@/components/team-nav/notifications";
import { ProjectsAppPowerKProvider } from "@/components/power-k/projects-app-provider";
// plane web components
import { ProjectAppSidebar } from "./_sidebar";
import { ExtendedProjectSidebar } from "./extended-project-sidebar";

function WorkspaceLayout() {
  const { workspaceSlug } = useParams();
  const { allowPermissions } = useUserPermissions();
  const slug = workspaceSlug?.toString();
  const member = allowPermissions([EUserPermissions.ADMIN, EUserPermissions.MEMBER], EUserPermissionsLevel.WORKSPACE);
  return (
    <LiveWorkspace.Provider value={member ? slug : undefined}>
      <ProjectsAppPowerKProvider />
      {slug && member && (
        <>
          <TeamLive workspaceSlug={slug} />
          <TeamNotificationEffects key={slug} workspaceSlug={slug} />
        </>
      )}
      <div className="relative flex h-full w-full flex-col overflow-hidden rounded-lg border border-subtle">
        <div id="full-screen-portal" className="absolute inset-0 w-full" />
        <div className="relative flex size-full overflow-hidden">
          <ProjectAppSidebar />
          <ExtendedProjectSidebar />
          <main className="relative flex h-full w-full flex-col overflow-hidden bg-surface-1">
            <Outlet />
          </main>
        </div>
      </div>
    </LiveWorkspace.Provider>
  );
}

export default observer(WorkspaceLayout);
