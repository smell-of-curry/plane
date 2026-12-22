/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogHeader,
  DialogHeading,
  DialogMain,
  DialogTitle,
} from "@makeplane/propel/components/dialog";
import { TeamProfileEditor } from "./profile-editor";
import { useTeamIndex, useTeamProfile } from "./hooks";

export function MemberProfileDialog({
  slug,
  userId,
  open,
  onClose,
}: {
  slug: string;
  userId: string;
  open: boolean;
  onClose: () => void;
}) {
  const { data: index } = useTeamIndex(open ? slug : "");
  const { data, error } = useTeamProfile(open ? slug : "", open ? userId : null);
  const person = data?.person;
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent size="lg" aria-label="Manage team profile">
        <DialogMain>
          <DialogHeader>
            <DialogHeading>
              <DialogTitle>Manage team profile</DialogTitle>
            </DialogHeading>
          </DialogHeader>
          <DialogBody>
            {error ? (
              <p role="alert" className="text-body-sm-regular text-danger">
                Could not load this team profile.
              </p>
            ) : person && index ? (
              <TeamProfileEditor key={person.id} slug={slug} person={person} people={index.people} canManage wide />
            ) : (
              <p className="text-body-sm-regular text-secondary">Loading team profile…</p>
            )}
          </DialogBody>
        </DialogMain>
      </DialogContent>
    </Dialog>
  );
}
