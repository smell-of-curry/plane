/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { observer } from "mobx-react";
// components
import { useTeamIssueAccess } from "@/components/team-qa/access";
// hooks
import { useAppTheme } from "@/hooks/store/use-app-theme";
import { useIssueDetail } from "@/hooks/store/use-issue-detail";
import { useUser } from "@/hooks/store/user";
import useSize from "@/hooks/use-window-size";
// local imports
import { isQaEnabledReview, qaReviewPropertyPlacement } from "./qa-review-layout";
import type { TIssueOperations } from "./root";
import { IssueDetailSidebarSections } from "./sidebar-sections";

type Props = {
  workspaceSlug: string;
  projectId: string;
  issueId: string;
  issueOperations: TIssueOperations;
  isEditable: boolean;
};

export const IssueDetailsSidebar = observer(function IssueDetailsSidebar(props: Props) {
  const { workspaceSlug, projectId, issueId, issueOperations, isEditable } = props;
  const windowSize = useSize();
  const { issueDetailSidebarCollapsed } = useAppTheme();
  const { data: currentUser } = useUser();
  const canUseTeam = useTeamIssueAccess(workspaceSlug, projectId);
  const {
    issue: { getIssueById },
  } = useIssueDetail();
  const issue = getIssueById(issueId);
  const qaReview = isQaEnabledReview({
    name: issue?.name,
    canUseTeam,
    hasUser: !!currentUser,
    isArchived: !!issue?.archived_at,
    archivedAt: issue?.archived_at,
  });
  const { showPrimaryInSidebar } = qaReviewPropertyPlacement({
    qaReview,
    width: windowSize[0],
    sidebarCollapsed: issueDetailSidebarCollapsed,
  });

  return (
    <div className="h-full w-full overflow-hidden overflow-y-auto px-6 py-6">
      <IssueDetailSidebarSections
        workspaceSlug={workspaceSlug}
        projectId={projectId}
        issueId={issueId}
        issueOperations={issueOperations}
        disabled={!isEditable}
        showUpdatedMeta
        showPrimaryProperties={showPrimaryInSidebar}
      />
    </div>
  );
});
