# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Project membership remains the authority for every workflow operation."""

from django.db.models import Q
from rest_framework.exceptions import NotFound, PermissionDenied

from plane.app.permissions import ROLE
from plane.db.models import Project, ProjectMember, WorkspaceMember


def active_members(project):
    from plane.team.access import projects

    return projects(project.workspace_id).filter(project=project)


def project_member(slug, project_id, user):
    project = (
        Project.objects.select_related("workspace")
        .filter(
            workspace__slug=slug,
            archived_at__isnull=True,
            id=project_id,
        )
        .first()
    )
    if not project:
        raise NotFound("Project unavailable.")
    membership = active_members(project).filter(member=user).first()
    if not membership:
        raise PermissionDenied("Project membership required.")
    return project, membership


def can_control(project, membership, module):
    if membership.member.is_bot:
        return False
    return (
        membership.role == ROLE.ADMIN.value
        or membership.member_id in (project.project_lead_id, module.lead_id if module else None)
        or WorkspaceMember.objects.filter(
            workspace_id=project.workspace_id, member_id=membership.member_id, is_active=True, role=ROLE.ADMIN.value
        ).exists()
    )


def visible_targets(user, slug):
    """Restrict both ends of cross-project relationships to visible work."""

    memberships = ProjectMember.objects.filter(
        workspace__slug=slug,
        workspace__deleted_at__isnull=True,
        project__deleted_at__isnull=True,
        member=user,
        is_active=True,
        member__member_workspace__is_active=True,
        member__member_workspace__workspace__slug=slug,
        member__member_workspace__deleted_at__isnull=True,
    )
    unrestricted = memberships.filter(Q(role__gt=ROLE.GUEST.value) | Q(project__guest_view_all_features=True))
    return Q(project_id__in=unrestricted.values("project_id")) | Q(
        project_id__in=memberships.values("project_id"), created_by=user
    )
