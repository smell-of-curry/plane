/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useMemo } from "react";
import { EUserPermissions, EUserPermissionsLevel } from "@plane/constants";
import { singleWorkspaceSlug } from "@plane/utils";
import { useUser, useUserPermissions } from "@/hooks/store/user";
import { useTeamIndex } from "../team-nav/use-team-index";

// Use the viewer's existing directory. Never fetch individual profiles to fill a membership table.
export function useMemberTeamRoles(slug: string) {
  const { data: viewer } = useUser();
  const { allowPermissions } = useUserPermissions();
  const enabled =
    !!slug &&
    slug === singleWorkspaceSlug &&
    allowPermissions([EUserPermissions.ADMIN, EUserPermissions.MEMBER], EUserPermissionsLevel.WORKSPACE, slug);
  const { data } = useTeamIndex(enabled ? slug : undefined);
  return useMemo(() => {
    const labels = new Map<string, string>();
    if (enabled && data && data.me === viewer?.id) {
      for (const person of data.people) {
        const role = person.role.trim();
        if (role || person.automated) {
          labels.set(person.id, [person.automated && "Agent", role].filter(Boolean).join(" · "));
        }
      }
    }
    return labels;
  }, [data, enabled, viewer?.id]);
}

export function MemberTeamRole({ label }: { label?: string }) {
  if (!label) return null;
  return (
    <span className="block w-36 text-body-xs-regular wrap-anywhere whitespace-normal text-secondary" title={label}>
      Team role · {label}
    </span>
  );
}
