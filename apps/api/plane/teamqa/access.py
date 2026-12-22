# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

from dataclasses import dataclass
from datetime import timedelta

from django.db.models import F
from django.utils import timezone
from rest_framework.exceptions import APIException, NotFound, PermissionDenied

from plane.db.models import Issue, ModuleIssue, ProjectMember
from plane.db.models.module import ModuleStatus
from plane.db.models.project import ROLE
from plane.db.models.state import StateGroup
from plane.team.access import projects, refresh as broadcast
from plane.teamflow.access import active_members, can_control
from plane.teamflow.models import FlowStep, StepStatus

from .connectors import Unavailable, beta_matches, project_settings
from .models import Review


class Conflict(APIException):
    status_code = 409
    default_detail = "This review changed. Refresh to see the current build."


@dataclass(frozen=True)
class Permissions:
    test: bool
    manage: bool
    release: bool


def signal(review):
    ids = projects(review.workspace_id).filter(project_id=review.project_id).values_list("member_id", flat=True)
    broadcast(review.workspace_id, ids)


def visible_projects(slug, user):
    return ProjectMember.objects.filter(
        workspace__slug=slug,
        workspace__deleted_at__isnull=True,
        project__workspace_id=F("workspace_id"),
        project__deleted_at__isnull=True,
        project__archived_at__isnull=True,
        member=user,
        member__is_active=True,
        member__member_workspace__workspace_id=F("workspace_id"),
        member__member_workspace__is_active=True,
        member__member_workspace__deleted_at__isnull=True,
        member__member_workspace__role__gte=ROLE.MEMBER.value,
        is_active=True,
        role__gte=ROLE.MEMBER.value,
    ).values("project_id")


def scoped_reviews():
    return (
        Review.objects.select_related("workspace", "project", "issue", "issue__state")
        .filter(
            project__workspace_id=F("workspace_id"),
            project__archived_at__isnull=True,
            project__deleted_at__isnull=True,
            issue__workspace_id=F("workspace_id"),
            issue__project_id=F("project_id"),
            issue__deleted_at__isnull=True,
            issue__archived_at__isnull=True,
            issue__is_draft=False,
            workspace__deleted_at__isnull=True,
        )
        .exclude(issue__state__group=StateGroup.TRIAGE)
    )


def issue_for(slug, issue_id, user, *, require_config=True):
    issue = (
        Issue.issue_objects.select_related("project", "workspace", "state")
        .filter(id=issue_id, workspace__slug=slug, project_id__in=visible_projects(slug, user))
        .first()
    )
    if not issue or (require_config and not project_settings(issue.project_id)):
        raise NotFound("Review is unavailable.")
    return issue


def module_links(issue):
    return ModuleIssue.objects.select_related("module").filter(
        issue=issue,
        workspace_id=issue.workspace_id,
        project_id=issue.project_id,
        module__workspace_id=issue.workspace_id,
        module__project_id=issue.project_id,
        module__deleted_at__isnull=True,
    )


def review_step(issue):
    return FlowStep.objects.filter(
        issue=issue,
        key="review",
        module_id__in=module_links(issue).values("module_id"),
    ).first()


def feature(issue):
    modules = list(module_links(issue).values_list("module__name", flat=True)[:2])
    return f"{modules[0]} · {issue.name}" if len(modules) == 1 else issue.name


def scope(issue):
    """Only unambiguous siblings on the same project's single active module."""
    modules = list(module_links(issue).values_list("module_id", flat=True)[:2])
    if len(modules) != 1:
        return [issue.pk]
    return list(
        ModuleIssue.objects.filter(
            module_id=modules[0],
            project_id=issue.project_id,
            workspace_id=issue.workspace_id,
            issue__workspace_id=issue.workspace_id,
            issue__project_id=issue.project_id,
            issue__deleted_at__isnull=True,
            issue__archived_at__isnull=True,
            issue__is_draft=False,
        )
        .exclude(issue__state__group=StateGroup.TRIAGE)
        .values_list("issue_id", flat=True)
    )


def roster(issue):
    from plane.team.agents import group_users

    group = group_users(str(issue.workspace_id), str(issue.project_id), "qa")
    return active_members(issue.project).filter(member_id__in=group, member__is_bot=False).select_related("member")


def permissions(issue, user):
    membership = active_members(issue.project).filter(member=user).select_related("member").first()
    if membership is None:
        raise PermissionDenied("Active project membership is required.")
    if user.is_bot:
        return Permissions(False, False, False)
    release = can_control(issue.project, membership, None)
    manage = release or module_links(issue).filter(module__lead=user).exists()
    return Permissions(manage or roster(issue).filter(member=user).exists(), manage, release)


def pause_reason(review):
    if review.paused:
        return "QA is paused by a project lead."
    if review.issue.state and review.issue.state.group in (StateGroup.CANCELLED, StateGroup.COMPLETED):
        return "This Review is closed."
    if not project_settings(review.project_id):
        return "The preview connection is disabled for this project."
    if module_links(review.issue).exclude(module__status=ModuleStatus.IN_PROGRESS, module__archived_at=None).exists():
        return "Testing requires an active module."
    step = FlowStep.objects.filter(issue_id=review.issue_id, key="review").first()
    if step and (
        step.status in (StepStatus.PAUSED, StepStatus.CANCELLED)
        or not module_links(review.issue).filter(module_id=step.module_id).exists()
    ):
        return "The review workflow is paused or has moved."
    return ""


def unavailable(review):
    if reason := pause_reason(review):
        return reason
    if review.reason:
        return review.reason
    try:
        if not beta_matches(project_settings(review.project_id), review.issue_id, review.observation):
            return "The BETA review configuration changed. Recheck the deployed build."
    except Unavailable as exc:
        return str(exc)
    if not review.checked_at or timezone.now() - review.checked_at > timedelta(minutes=5):
        return "Recheck the preview before continuing."
    return ""
