# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Transactional wake-ups plus a bounded recovery pass for missed bulk edits."""

from functools import partial

from celery import shared_task
from django.db import transaction
from django.db.models import Q

from plane.db.models import IssueRelation
from plane.db.models.module import ModuleStatus

from .models import FlowStep, RunPhase, StepStatus, WorkRun


@shared_task(acks_late=True, ignore_result=True)
def reconcile_step(issue_id):
    from .engine import reconcile

    reconcile(issue_id)


def _enqueue(condition):
    ids = FlowStep.objects.exclude(role="").filter(condition).order_by().values_list("issue_id", flat=True)
    for issue_id in ids.distinct().iterator(chunk_size=200):
        reconcile_step.delay(str(issue_id))


def wake_module(module_id):
    from plane.teamqa.tasks import wake_review

    wake_review(module_id)
    transaction.on_commit(partial(_enqueue, Q(module_id=module_id)), robust=True)


def wake_agent(agent_id, project_id=None):
    condition = Q(agent_id=agent_id)
    if project_id:
        condition &= Q(module__project_id=project_id)
    transaction.on_commit(partial(_enqueue, condition), robust=True)


def wake_issue(issue_id):
    wake_issues([issue_id])


def wake_issues(issue_ids):
    ids = [str(item) for item in issue_ids if item]
    if not ids:
        return
    modules = FlowStep.objects.filter(issue_id__in=ids).values("module_id")
    affected = IssueRelation.objects.filter(relation_type="blocked_by", related_issue_id__in=ids).values("issue_id")
    condition = Q(module_id__in=modules) | Q(issue_id__in=affected)
    transaction.on_commit(partial(_enqueue, condition), robust=True)


@shared_task(ignore_result=True)
def reconcile_workflows():
    # Eligibility is never inferred from names. Even the safety net only
    # visits registered stages with an explicit role, and never calls a model
    # to check whether a human answered.
    live = WorkRun.objects.filter(phase__in=(RunPhase.QUEUED, RunPhase.RUNNING, RunPhase.STOPPING)).values("step_id")
    active = Q(
        module__status=ModuleStatus.IN_PROGRESS,
        module__deleted_at__isnull=True,
        module__archived_at__isnull=True,
        issue__deleted_at__isnull=True,
        issue__archived_at__isnull=True,
        status__in=(StepStatus.IDLE, StepStatus.HELD, StepStatus.WAITING),
    )
    reviewers = Q(
        module__status=ModuleStatus.IN_PROGRESS,
        module__deleted_at__isnull=True,
        module__archived_at__isnull=True,
        status=StepStatus.DELIVERED,
        role="reviewer",
        issue__deleted_at__isnull=True,
        issue__archived_at__isnull=True,
        issue__state__group__in=("unstarted", "started"),
    )
    _enqueue(active | reviewers | Q(issue_id__in=live))
