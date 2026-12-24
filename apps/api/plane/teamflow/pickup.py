# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Claim at most one ready unassigned coding item for a mapped engineer.

Called only for projects with coordination enabled.
This module never scans other projects, never takes over assigned work, and
never infers coding intent from a title.
"""

from datetime import timedelta
from uuid import UUID

from django.db import transaction
from django.utils import timezone

from plane.bgtasks.issue_activities_task import track_assignees
from plane.db.models import (
    Issue,
    IssueAssignee,
    IssueLabel,
    IssueLink,
    Module,
    ModuleIssue,
    Project,
)
from plane.db.models.module import ModuleStatus
from plane.db.models.state import StateGroup
from plane.team.agents import eligible
from plane.team.models import Agent, Job

from .brief import digest
from .context import Hold, dependencies, in_scope, snapshot
from .engine import _locked, _native_activity
from .handoff import record
from .models import Application, Brief, FlowStep, LIVE_PHASES, StepStatus, WorkRun
from .tasks import wake_issue
from .templates import DEFAULT_QA, PLAN_KEYS, ROLES, _config, project_repositories

WORK_KEYS = ("coding", "res-integration")
STOPPED = (StepStatus.PAUSED, StepStatus.CANCELLED, StepStatus.MANUAL, StepStatus.FAILED, StepStatus.DELIVERED)
INTENT = {"coding", "ready for development"}
ACTIVE_JOBS = ("pending", "running")
OPEN_WORK = (StepStatus.IDLE, StepStatus.HELD, StepStatus.QUEUED, StepStatus.RUNNING, StepStatus.WAITING)
CLOSED = {StateGroup.COMPLETED.value, StateGroup.CANCELLED.value}


def sweep(project, engineer):
    """Assign one ready unassigned Todo to this engineer, or return None.

    Limits: one claim per call; registered coding/res-integration steps first;
    standalone items only with a human brief and an explicit coding label;
    no title matching, no bulk enrolment, no takeover of paused/manual work,
    no claim when a pull request is already linked.
    """
    project = _project(project)
    if not project:
        return None
    with transaction.atomic():
        locked = Project.objects.select_for_update().filter(pk=project.pk).first()
        worker = _worker(project, engineer)
        if not locked or not worker:
            return None
        claimed = _claim_registered(locked, worker) or _claim_standalone(locked, worker)
        if claimed:
            wake_issue(claimed)
        return claimed


def _project(project):
    try:
        project_id = project.pk if isinstance(project, Project) else UUID(str(project))
    except (TypeError, ValueError, AttributeError):
        return None
    return (
        Project.objects.select_related("workspace")
        .filter(pk=project_id, deleted_at__isnull=True, archived_at__isnull=True, workspace__deleted_at__isnull=True)
        .first()
    )


def _worker(project, engineer):
    if not isinstance(engineer, Agent):
        return None
    match = (
        eligible(project.workspace_id, project.id)
        .filter(pk=engineer.pk, role="engineer", permissions__contains=["work"])
        .first()
    )
    if not match:
        return None
    worker = Agent.objects.select_for_update().filter(pk=match.pk).first()
    if not worker:
        return None
    worker = Agent.objects.select_related("profile", "profile__user").get(pk=worker.pk)
    if worker.paused or not worker.concurrency or not worker.daily_limit or "work" not in worker.permissions:
        return None
    user = worker.profile.user
    if not user.is_bot or not user.is_active:
        return None
    live = WorkRun.objects.filter(agent_id=user.id, phase__in=LIVE_PHASES).count()
    jobs = Job.objects.filter(agent=worker, kind="work", status__in=ACTIVE_JOBS).count()
    owned = (
        FlowStep.objects.filter(agent_id=user.id, role="engineer", status__in=OPEN_WORK)
        .exclude(issue__state__group__in=CLOSED)
        .count()
    )
    if max(live, jobs, owned) >= worker.concurrency:
        return None
    recent = Job.objects.filter(agent=worker, created_at__gte=timezone.now() - timedelta(days=1)).count()
    if recent >= worker.daily_limit:
        return None
    return worker


def _claim_registered(project, worker):
    steps = (
        FlowStep.objects.filter(
            module__project_id=project.id,
            module__workspace_id=project.workspace_id,
            module__status=ModuleStatus.IN_PROGRESS,
            module__deleted_at__isnull=True,
            module__archived_at__isnull=True,
            key__in=WORK_KEYS,
            issue__project_id=project.id,
            issue__workspace_id=project.workspace_id,
            issue__deleted_at__isnull=True,
            issue__archived_at__isnull=True,
            issue__is_draft=False,
            issue__state__group=StateGroup.UNSTARTED,
        )
        .exclude(status__in=STOPPED)
        .exclude(role__in=("reviewer", "qa"))
        .order_by("issue__sequence_id")
        .values_list("issue_id", flat=True)
    )
    for issue_id in steps:
        claimed = _try_registered(project, worker, issue_id)
        if claimed:
            return claimed
    return None


def _try_registered(project, worker, issue_id):
    try:
        with transaction.atomic():
            step, run = _locked(issue_id)
            if not step or run or not _open_step(step, worker):
                return None
            if not _ready_issue(step.issue, project) or _source(project, step.module):
                return None
            _assign(step, worker)
            snapshot(step)
            record(step, "claimed", "Claimed ready unassigned work.", worker.profile.user_id)
            return step.issue_id
    except Hold:
        return None


def _claim_standalone(project, worker):
    taken = set(FlowStep.objects.filter(module__project_id=project.id).values_list("issue_id", flat=True))
    labeled = [
        issue_id
        for issue_id, name in IssueLabel.objects.filter(
            project_id=project.id, deleted_at__isnull=True, label__deleted_at__isnull=True
        ).values_list("issue_id", "label__name")
        if (name or "").strip().casefold() in INTENT
    ]
    issues = (
        Issue.issue_objects.filter(
            id__in=labeled,
            project_id=project.id,
            workspace_id=project.workspace_id,
            deleted_at__isnull=True,
            archived_at__isnull=True,
            is_draft=False,
            state__group=StateGroup.UNSTARTED,
        )
        .exclude(id__in=taken)
        .order_by("sequence_id")
        .values_list("id", flat=True)
    )
    for issue_id in issues:
        claimed = _try_standalone(project, worker, issue_id)
        if claimed:
            return claimed
    return None


def _try_standalone(project, worker, issue_id):
    try:
        with transaction.atomic():
            issue = (
                Issue.all_objects.select_for_update(of=("self",))
                .select_related("project", "workspace", "state")
                .filter(id=issue_id, project_id=project.id, workspace_id=project.workspace_id)
                .first()
            )
            if not issue or FlowStep.objects.filter(issue=issue).exists():
                return None
            module = _solo_module(project, issue)
            brief = _human_brief(issue, project)
            if (
                not module
                or not brief
                or not _intent(issue)
                or not _ready_issue(issue, project)
                or dependencies(issue)[0]
                or _source(project, module)
            ):
                return None
            repositories = list(project_repositories(project.id).values())
            if not repositories:
                return None
            Application.objects.create(
                module=module,
                project=project,
                payload_hash=digest([str(module.id), str(issue.id), "pickup"]),
                template="custom",
                repositories=repositories,
                qa=DEFAULT_QA,
                creator=brief.updated_by,
            )
            step = FlowStep.objects.create(
                issue=issue,
                module=module,
                key="coding",
                independent=True,
                role="engineer",
                agent_id=worker.profile.user_id,
            )
            step.issue = issue
            step.module = module
            _assign(step, worker, already_owned=True)
            snapshot(step)
            record(step, "claimed", "Claimed ready unassigned work.", worker.profile.user_id)
            return issue.id
    except Hold:
        return None


def _open_step(step, worker):
    if step.key not in WORK_KEYS or step.status in STOPPED:
        return False
    if step.role and step.role != ROLES.get(step.key):
        return False
    if step.agent_id and step.agent_id != worker.profile.user_id:
        return False
    if not in_scope(step) or step.module.status != ModuleStatus.IN_PROGRESS:
        return False
    if not Application.objects.filter(module=step.module, project_id=step.issue.project_id).exists():
        return False
    plan = FlowStep.objects.filter(module_id=step.module_id, key__in=PLAN_KEYS).select_related("issue__state").first()
    if plan and (not plan.issue.state_id or plan.issue.state.group != StateGroup.COMPLETED):
        return False
    return True


def _ready_issue(issue, project):
    if (
        not issue
        or issue.project_id != project.id
        or issue.deleted_at
        or issue.archived_at
        or issue.is_draft
        or not issue.state_id
        or issue.state.group != StateGroup.UNSTARTED
    ):
        return False
    if IssueAssignee.objects.filter(issue_id=issue.id).exists():
        return False
    return not IssueLink.objects.filter(
        issue_id=issue.id, project_id=project.id, url__iregex=r"/(pulls?|merge_requests)/"
    ).exists()


def _assign(step, worker, already_owned=False):
    user_id = worker.profile.user_id
    if not already_owned:
        step.role = "engineer"
        step.agent_id = user_id
        step.status = StepStatus.IDLE
        step.hold = ""
        step.save(update_fields=["role", "agent", "status", "hold", "updated_at"])
    assignment = IssueAssignee(
        project=step.issue.project,
        issue=step.issue,
        assignee_id=user_id,
        created_by_id=user_id,
        updated_by_id=user_id,
    )
    assignment.save(disable_auto_set_user=True)
    _native_activity(step.issue, user_id, {"assignee_ids": []}, {"assignee_ids": [str(user_id)]}, track_assignees)
    step.agent_id = user_id


def _solo_module(project, issue):
    links = list(
        ModuleIssue.objects.filter(
            issue=issue,
            project_id=project.id,
            workspace_id=project.workspace_id,
            module__deleted_at__isnull=True,
            module__archived_at__isnull=True,
        ).select_related("module")
    )
    if len(links) != 1:
        return None
    module = Module.objects.select_for_update().filter(pk=links[0].module_id, project_id=project.id).first()
    if not module or module.status != ModuleStatus.IN_PROGRESS:
        return None
    if Application.objects.filter(module=module).exists() or FlowStep.objects.filter(module=module).exists():
        return None
    if ModuleIssue.objects.filter(issue=issue).exclude(module=module).exists():
        return None
    return module


def _human_brief(issue, project):
    brief = (
        Brief.objects.select_related("updated_by")
        .filter(issue=issue, project_id=project.id, workspace_id=project.workspace_id)
        .first()
    )
    if not brief or not brief.updated_by_id or brief.updated_by.is_bot:
        return None
    if not (brief.outcome or "").strip() or not (brief.acceptance or "").strip():
        return None
    return brief


def _intent(issue):
    names = IssueLabel.objects.filter(issue=issue, label__deleted_at__isnull=True, deleted_at__isnull=True).values_list(
        "label__name", flat=True
    )
    return any((name or "").strip().casefold() in INTENT for name in names)


def _source(project, module):
    source = _config("TEAM_FLOW_SOURCE_MODULES", project.id, None)
    return str(module.id) == str(source) or module.name.strip().casefold() == "template module"
