# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

from collections import defaultdict
from dataclasses import dataclass
from datetime import timedelta

from django.db.models import F
from django.utils import timezone
from rest_framework.exceptions import APIException, NotFound, PermissionDenied

from plane.db.models import Issue, ModuleIssue, ProjectMember, WorkspaceMember
from plane.db.models.module import ModuleStatus
from plane.db.models.project import ROLE
from plane.db.models.state import StateGroup
from plane.team.access import projects, refresh as broadcast
from plane.team.models import Participant, Room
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


def pause_reason(review, *, modules=None, step=None):
    if review.paused:
        return "QA is paused by a project lead."
    if review.issue.state and review.issue.state.group in (StateGroup.CANCELLED, StateGroup.COMPLETED):
        return "This Review is closed."
    if not project_settings(review.project_id):
        return "The preview connection is disabled for this project."
    if modules is None:
        modules = [link.module for link in module_links(review.issue)]
        step = FlowStep.objects.filter(issue_id=review.issue_id, key="review").first()
    if any(module.status != ModuleStatus.IN_PROGRESS or module.archived_at for module in modules):
        return "Testing requires an active module."
    if step and (
        step.status in (StepStatus.PAUSED, StepStatus.CANCELLED)
        or all(module.pk != step.module_id for module in modules)
    ):
        return "The review workflow is paused or has moved."
    return ""


def unavailable(review, *, modules=None, step=None):
    if reason := pause_reason(review, modules=modules, step=step):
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


def list_access(reviews, user):
    """Same permissions(), feature(), and unavailable() as the per-review path, in a flat query count."""
    reviews = list(reviews)
    if not reviews:
        return {}
    workspace_id = reviews[0].workspace_id
    project_ids = {review.project_id for review in reviews}
    issue_ids = {review.issue_id for review in reviews}
    roles = dict(
        projects(workspace_id).filter(member=user, project_id__in=project_ids).values_list("project_id", "role")
    )
    if any(review.workspace_id != workspace_id or review.project_id not in roles for review in reviews):
        raise PermissionDenied("Active project membership is required.")
    admin = WorkspaceMember.objects.filter(
        workspace_id=workspace_id, member=user, is_active=True, role=ROLE.ADMIN.value
    ).exists()

    modules = defaultdict(list)
    for link in (
        ModuleIssue.objects.filter(
            issue_id__in=issue_ids,
            workspace_id=workspace_id,
            project_id=F("issue__project_id"),
            module__project_id=F("project_id"),
            module__workspace_id=workspace_id,
            module__deleted_at=None,
        )
        .select_related("module")
        .only("issue_id", "module__name", "module__lead_id", "module__status", "module__archived_at")
    ):
        modules[link.issue_id].append(link.module)

    # Match group_users(): only the first configured QA room grants access.
    rooms = dict(
        Room.objects.filter(workspace_id=workspace_id, project_id__in=project_ids, kind="group", purpose="qa")
        .order_by("project_id", "pk")
        .distinct("project_id")
        .values_list("project_id", "pk")
    )
    joined = set(Participant.objects.filter(room_id__in=rooms.values(), user=user).values_list("room_id", flat=True))
    steps = {
        step.issue_id: step
        for step in FlowStep.objects.filter(issue_id__in=issue_ids, key="review").only("issue_id", "module_id", "status")
    }
    access = {}
    for review in reviews:
        linked = modules[review.issue_id]
        name = f"{linked[0].name} · {review.issue.name}" if len(linked) == 1 else review.issue.name
        release = not user.is_bot and (
            admin or roles[review.project_id] == ROLE.ADMIN.value or user.pk == review.project.project_lead_id
        )
        manage = release or (not user.is_bot and any(module.lead_id == user.pk for module in linked))
        test = manage or (not user.is_bot and rooms.get(review.project_id) in joined)
        reason = unavailable(review, modules=linked, step=steps.get(review.issue_id)) if test else ""
        access[review.pk] = (Permissions(test, manage, release), name, reason)
    return access
