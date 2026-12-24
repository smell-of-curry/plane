/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { isEmpty } from "lodash-es";
import { observer } from "mobx-react";
import { useParams } from "@/app/compat/workspace-router";
import { TeamNotifications } from "@/components/team-nav/notifications";
// plane helpers
import { EUserPermissions, EUserPermissionsLevel } from "@plane/constants";
// components
import { SidebarWrapper } from "@/components/sidebar/sidebar-wrapper";
import { TeamSidebarSections } from "@/components/team-nav";
import { NeedsTestingSidebar } from "@/components/team-qa/needs-testing";
import { SidebarFavoritesMenu } from "@/components/workspace/sidebar/favorites/favorites-menu";
import { SidebarProjectsList } from "@/components/workspace/sidebar/projects-list";
import { SidebarQuickActions } from "@/components/workspace/sidebar/quick-actions";
import { SidebarMenuItems } from "@/components/workspace/sidebar/sidebar-menu-items";
// hooks
import { useFavorite } from "@/hooks/store/use-favorite";
import { useUserPermissions } from "@/hooks/store/user";

export const AppSidebar = observer(function AppSidebar() {
  // store hooks
  const { workspaceSlug } = useParams();
  const { allowPermissions } = useUserPermissions();
  const { groupedFavorites } = useFavorite();

  // derived values
  const canPerformWorkspaceMemberActions = allowPermissions(
    [EUserPermissions.ADMIN, EUserPermissions.MEMBER],
    EUserPermissionsLevel.WORKSPACE
  );

  const isFavoriteEmpty = isEmpty(groupedFavorites);

  return (
    <SidebarWrapper
      title="Projects"
      notifications={
        canPerformWorkspaceMemberActions && workspaceSlug ? (
          <TeamNotifications key={String(workspaceSlug)} workspaceSlug={String(workspaceSlug)} />
        ) : null
      }
      quickActions={<SidebarQuickActions />}
    >
      <TeamSidebarSections
        enabled={canPerformWorkspaceMemberActions}
        navigation={<SidebarMenuItems />}
        favorites={
          canPerformWorkspaceMemberActions ? (
            <>
              {!isFavoriteEmpty && <SidebarFavoritesMenu />}
              {workspaceSlug ? <NeedsTestingSidebar workspaceSlug={String(workspaceSlug)} /> : null}
            </>
          ) : null
        }
        projects={<SidebarProjectsList />}
      />
    </SidebarWrapper>
  );
});
