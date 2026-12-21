# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

from celery import shared_task
from django.db import transaction
from django.db.models import Q
from django.utils import timezone

from plane.db.models import Issue
from plane.db.models.module import ModuleStatus
from plane.db.models.state import StateGroup
from plane.teamflow.models import FlowStep, StepStatus

from .access import pause_reason, scoped_reviews, signal, unavailable
from .connectors import project_settings
from .models import Check
from .outcomes import move
from .prepare import prepare
from .service import enroll, refresh


def wake_review(module_id):
    """Do not wait for the periodic scan after adoption or a new draft on an existing PR."""

    def committed():
        steps = FlowStep.objects.filter(
            key="review",
            module_id=module_id,
            module__status=ModuleStatus.IN_PROGRESS,
            module__archived_at=None,
            module__deleted_at=None,
        ).values("issue_id")
        for issue in Issue.issue_objects.filter(id__in=steps).exclude(
            state__group__in=[StateGroup.COMPLETED, StateGroup.CANCELLED]
        ):
            review = enroll(issue)
            if review and not pause_reason(review):
                synchronize_review.delay(str(review.pk))

    transaction.on_commit(committed, robust=True)


@shared_task(ignore_result=True)
def synchronize_reviews():
    """Only explicitly adopted Review steps enter reconciliation. A short title is never authority."""
    steps = FlowStep.objects.filter(
        key="review",
        module__status=ModuleStatus.IN_PROGRESS,
        module__archived_at=None,
        module__deleted_at=None,
        issue__deleted_at=None,
        issue__qa_review__isnull=True,
    ).values("issue_id")
    for item in Issue.issue_objects.filter(id__in=steps).exclude(
        state__group__in=[StateGroup.COMPLETED, StateGroup.CANCELLED]
    ):
        if project_settings(item.project_id):
            enroll(item)
    due = timezone.now() - timezone.timedelta(seconds=75)
    for review in scoped_reviews().filter(Q(checked_at__isnull=True) | Q(checked_at__lt=due), paused=False):
        if not pause_reason(review):
            synchronize_review.delay(str(review.pk))


@shared_task(ignore_result=True, soft_time_limit=80, time_limit=100)
def synchronize_review(issue_id):
    from .notices import coordinate

    build = refresh(issue_id)
    if build:
        prepare(build)
        coordinate(build.pk)
    reconcile_state(issue_id)


@transaction.atomic
def reconcile_state(issue_id):
    """Reflect a blocked retail handoff without moving a card under active code review."""
    from plane.team.agents import agent_for

    issue = (
        Issue.issue_objects.select_for_update(of=("self",))
        .select_related("project", "state")
        .filter(id=issue_id)
        .first()
    )
    if not issue or not issue.state or issue.state.group not in (StateGroup.STARTED, StateGroup.UNSTARTED):
        return
    step = FlowStep.objects.select_for_update().filter(issue=issue, key="review").first()
    if not step or step.status != StepStatus.DELIVERED:
        return
    review = scoped_reviews().select_for_update(of=("self",)).filter(pk=issue_id).first()
    if not review or pause_reason(review):
        return
    build = review.builds.filter(superseded_at=None).first()
    if build and build.approved_at:
        return
    pending = set()
    if build:
        pending = set(
            build.checks.filter(revised_at=None)
            .exclude(status__in=[Check.Status.PASSED, Check.Status.EXCEPTION])
            .values_list("status", flat=True)
        )
    held = bool(unavailable(review)) or not build or (build.questions and not pending)
    if held or (pending and pending.issubset({Check.Status.BLOCKED, Check.Status.FAILED})):
        state = StateGroup.UNSTARTED
    elif Check.Status.CLAIMED in pending:
        state = StateGroup.STARTED
    else:
        return
    if issue.state.group == state:
        return
    coordinator = agent_for(str(review.workspace_id), str(review.project_id), "qa")
    if coordinator:
        move(issue, state, coordinator)
        signal(review)
