/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { EUserPermissions, EUserPermissionsLevel } from "@plane/constants";
import { useUserPermissions } from "@/hooks/store/user";

const staff = [EUserPermissions.ADMIN, EUserPermissions.MEMBER];

export function useTeamIssueAccess(workspaceSlug: string, projectId: string) {
  const { allowPermissions } = useUserPermissions();
  return (
    allowPermissions(staff, EUserPermissionsLevel.WORKSPACE, workspaceSlug) &&
    allowPermissions(staff, EUserPermissionsLevel.PROJECT, workspaceSlug, projectId)
  );
}
