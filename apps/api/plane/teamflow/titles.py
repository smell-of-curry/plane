# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Contextual display only. The work item's editable name always stays short."""

from plane.db.models import ModuleIssue


def title_for(issue, viewer_id):
    from .access import active_members
    from .templates import STAGES

    if issue.name.strip().casefold() not in {name.casefold() for name, _ in STAGES.values()}:
        return issue.name
    # A notification batch uses the same Issue instance for all recipients.
    # Never include module names for guests or inactive users.
    if not hasattr(issue, "_stage_audience"):
        name = (
            ModuleIssue.objects.filter(
                issue=issue,
                workspace_id=issue.workspace_id,
                project_id=issue.project_id,
                module__project_id=issue.project_id,
                module__workspace_id=issue.workspace_id,
                module__deleted_at__isnull=True,
                module__archived_at__isnull=True,
            )
            .order_by("-created_at", "id")
            .values_list("module__name", flat=True)
            .first()
        )
        audience = (
            {str(user_id) for user_id in active_members(issue.project).values_list("member_id", flat=True)}
            if name
            else set()
        )
        issue._stage_audience = (name, audience)
    name, audience = issue._stage_audience
    return f"{name} · {issue.name}" if str(viewer_id) in audience else issue.name
