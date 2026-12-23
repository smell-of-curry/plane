/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import useSWR from "swr";
import { observer } from "mobx-react";
import { EUserPermissions } from "@plane/constants";
import { singleWorkspaceSlug } from "@plane/utils";
import { useWorkspace } from "@/hooks/store/use-workspace";
import { useUserPermissions } from "@/hooks/store/user";
import { teamClient } from "./client";
import { useTeamIndex } from "./hooks";
import { TeamProfileEditor } from "./profile-editor";

export const TeamAccountProfile = observer(function TeamAccountProfile({ userId }: { userId: string }) {
  const { getWorkspaceRoleByWorkspaceSlug } = useUserPermissions();
  const { getWorkspaceBySlug } = useWorkspace();
  // Direct account-settings URLs do not mount the workspace permission loader.
  const workspaceRole =
    getWorkspaceRoleByWorkspaceSlug(singleWorkspaceSlug) ?? getWorkspaceBySlug(singleWorkspaceSlug)?.role;
  const canEditTeam =
    !!singleWorkspaceSlug && (workspaceRole === EUserPermissions.ADMIN || workspaceRole === EUserPermissions.MEMBER);
  const { data: index, error: teamError, mutate: reloadTeam } = useTeamIndex(canEditTeam ? singleWorkspaceSlug : "");
  const guest = !!singleWorkspaceSlug && workspaceRole === EUserPermissions.GUEST;
  const self = useSWR(
    guest ? ["guest-profile", singleWorkspaceSlug, userId] : null,
    () => teamClient.ownProfile(singleWorkspaceSlug),
    { shouldRetryOnError: false }
  );
  const me = guest
    ? self.data?.id === userId
      ? self.data
      : undefined
    : index?.me === userId
      ? index.people.find((person) => person.id === userId)
      : undefined;

  if (!canEditTeam && !guest) return null;
  return (
    <section className="mt-7 min-w-0 border-t border-subtle pt-5">
      <h3 className="text-body-md-semibold text-primary">Team profile</h3>
      <p className="mt-1 mb-4 text-body-sm-regular text-secondary">
        {guest
          ? "Your team role describes what you do. Your workspace access stays the same."
          : "Teammates can see these details. Your team role describes what you do and does not change your access."}
      </p>
      {me ? (
        <TeamProfileEditor
          key={me.id}
          slug={singleWorkspaceSlug}
          person={me}
          people={index?.people ?? []}
          wide
          onSelfSaved={guest ? (person) => self.mutate(person, false) : undefined}
        />
      ) : (guest ? self.error || self.data : teamError || index) ? (
        <button
          type="button"
          className="text-body-sm-medium text-accent-primary"
          onClick={() => void (guest ? self.mutate() : reloadTeam())}
        >
          Couldn’t load team profile. Try again
        </button>
      ) : (
        <p role="status" className="text-body-sm-regular text-secondary">
          Loading team profile…
        </p>
      )}
    </section>
  );
});
