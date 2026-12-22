/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useMemo, useState } from "react";
import { EUserPermissions, EUserPermissionsLevel } from "@plane/constants";
import { singleWorkspaceSlug } from "@plane/utils";
import { useUser, useUserPermissions } from "@/hooks/store/user";
import { useTeamIndex } from "../team-nav/use-team-index";
import { MemberProfileDialog } from "./member-profile-dialog";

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
    const labels = new Map<string, { label: string; human: boolean }>();
    if (enabled && data && data.me === viewer?.id) {
      for (const person of data.people) {
        const role = person.role.trim();
        labels.set(person.id, {
          label: [person.automated && "Agent", role].filter(Boolean).join(" · "),
          human: !person.automated,
        });
      }
    }
    return labels;
  }, [data, enabled, viewer?.id]);
}

export function MemberTeamRole({
  label,
  slug,
  userId,
  editable,
}: {
  label?: string;
  slug: string;
  userId: string;
  editable: boolean;
}) {
  const [open, setOpen] = useState(false);
  const style = "block w-36 truncate text-left text-body-sm-regular text-secondary";
  if (!editable || singleWorkspaceSlug !== slug) {
    return (
      <span className={style} title={label}>
        {label || "—"}
      </span>
    );
  }
  return (
    <>
      <button
        type="button"
        className={
          style +
          " cursor-pointer rounded py-1 hover:text-accent-primary hover:underline focus-visible:ring-2 focus-visible:ring-accent-strong"
        }
        onClick={() => setOpen(true)}
        title={label ? "Edit team role · " + label : "Set team role"}
        aria-label={label ? "Edit team role · " + label : "Set team role"}
      >
        {label || "Set team role"}
      </button>
      {open && <MemberProfileDialog slug={slug} userId={userId} open onClose={() => setOpen(false)} />}
    </>
  );
}
