# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Reconcile the normal Plane actions with one durable external run per step.

Every check that matters to a claim runs again at callback time. External
requests use a persistent run key and execute after committing, without
holding team or work item locks.
"""

import json
from datetime import timedelta
from functools import partial
from uuid import UUID

from django.conf import settings
from django.db import transaction
from django.utils import timezone
from rest_framework.exceptions import ValidationError

from plane.bgtasks.issue_activities_task import track_assignees, track_state
from plane.bgtasks.webhook_task import model_activity
from plane.db.models import Issue, IssueActivity, IssueAssignee, IssueLink, State, StateGroup
from plane.teamqa.connectors import clean

from .access import active_members
from .brief import RevisionConflict, digest
from .context import Hold, active_agent, dependencies, has_owner, in_scope, pending_questions, snapshot
from .handoff import (
    Report,
    add_blockers,
    ask_questions,
    attach_prs,
    notify_delivery,
    record,
    request_clarification,
)
from .models import LIVE_PHASES, Event, FlowStep, Handoff, RunPhase, StepStatus, WorkRun

STOPPED = (StepStatus.PAUSED, StepStatus.CANCELLED, StepStatus.MANUAL, StepStatus.FAILED)
PROBE_AFTER = timedelta(minutes=2)


def _locked(issue_id):
    # Acquire locks in one order for callbacks, administrative actions and
    # concurrent signal/beat deliveries.
    issue = (
        Issue.all_objects.select_for_update(of=("self",))
        .select_related("project", "workspace", "state")
        .filter(id=issue_id)
        .first()
    )
    if not issue:
        return None, None
    step = (
        FlowStep.objects.select_for_update(of=("self", "module")).select_related("module").filter(issue=issue).first()
    )
    if not step:
        return None, None
    step.issue = issue
    run = WorkRun.objects.select_for_update().filter(step=step, phase__in=LIVE_PHASES).first()
    return step, run


def _native_activity(issue, actor_id, before, after, tracker):
    entries = []
    tracker(
        after,
        before,
        str(issue.id),
        str(issue.project_id),
        str(issue.workspace_id),
        str(actor_id),
        entries,
        int(timezone.now().timestamp()),
    )
    IssueActivity.objects.bulk_create(entries)
    transaction.on_commit(
        partial(
            model_activity.delay,
            model_name="issue",
            model_id=str(issue.id),
            requested_data=after,
            current_instance=json.dumps(before),
            actor_id=str(actor_id),
            slug=issue.workspace.slug,
            origin=settings.WEB_URL or settings.APP_BASE_URL,
        ),
        robust=True,
    )


def _move(step, group, actor_id):
    issue = step.issue
    if issue.state.group == group:
        return
    state = State.objects.filter(project_id=issue.project_id, workspace_id=issue.workspace_id, group=group).first()
    if not state:
        raise ValidationError("The project needs the corresponding work item state.")
    before = {"state_id": str(issue.state_id)}
    issue.state = state
    issue.updated_by_id = actor_id
    issue.save(update_fields=["state", "updated_at", "updated_by"], disable_auto_set_user=True)
    _native_activity(issue, actor_id, before, {"state_id": str(state.id)}, track_state)


def _return_to_todo(step, actor_id):
    if (
        in_scope(step)
        and has_owner(step)
        and step.issue.state.group == StateGroup.STARTED
        and active_members(step.issue.project).filter(member_id=actor_id).exists()
    ):
        _move(step, StateGroup.UNSTARTED, actor_id)


def _stop(run):
    if run and run.phase != RunPhase.STOPPING:
        run.phase = RunPhase.STOPPING
        run.next_check = None
        run.save(update_fields=["phase", "next_check", "updated_at"])


def _held(step, run, exc):
    _stop(run)
    if step.status in STOPPED:
        return
    if run and not exc.manual:
        _return_to_todo(step, step.agent_id)
    if exc.manual:
        status = StepStatus.MANUAL
    elif step.status == StepStatus.WAITING:
        status = StepStatus.WAITING
    elif step.status == StepStatus.DELIVERED:
        # Reviewer waits on the next head. No repeated activity for polling.
        return
    else:
        status = StepStatus.HELD
    reason = exc.reason[:512]
    if status != step.status or reason != step.hold:
        step.status, step.hold = status, reason
        step.save(update_fields=["status", "hold", "updated_at"])
        record(step, "suspended", reason, None, run=run)
    if exc.clarify:
        request_clarification(step, reason)


def _schedule(run, kind, context=None):
    # A short delivery reservation prevents a signal and the recovery sweep
    # dispatching simultaneously. The adapter also deduplicates by UUID.
    now = timezone.now()
    if run.next_check and run.next_check > now:
        return None
    run.next_check = now + PROBE_AFTER
    if kind == "dispatch":
        run.attempts += 1
    run.save(update_fields=["next_check", "attempts", "updated_at"])
    return kind, str(run.id), str(run.agent_id), context


@transaction.atomic
def _plan(issue_id):
    step, run = _locked(issue_id)
    if not step or not step.role:
        return None
    if run and run.phase == RunPhase.STOPPING:
        return _schedule(run, "stop")
    if not run and (step.status in STOPPED or (step.status == StepStatus.DELIVERED and step.role != "reviewer")):
        return None
    try:
        due = not run or not run.next_check or run.next_check <= timezone.now()
        current = snapshot(step, run, include_answers=due)
    except Hold as exc:
        _held(step, run, exc)
        return _schedule(run, "stop") if run else None

    if not run:
        run = WorkRun.objects.create(step=step, agent_id=step.agent_id, input_hash=current.fingerprint)
        step.status = StepStatus.QUEUED
        step.hold = ""
        step.plan_version = current.plan_version
        step.save(update_fields=["status", "hold", "plan_version", "updated_at"])
        record(step, "queued", "Waiting for available execution capacity.", step.agent_id, run=run)
    kind = "inspect" if run.accepted_at else "dispatch"
    return _schedule(run, kind, current.payload)


def reconcile(issue_id):
    from plane.team import agents

    decision = _plan(issue_id)
    if not decision:
        return
    kind, run_id, agent_id, context = decision
    live = WorkRun.objects.filter(id=run_id)
    if kind == "stop":
        if agents.cancel_work(run_id) is not False:
            live.filter(phase=RunPhase.STOPPING).update(phase=RunPhase.STOPPED, updated_at=timezone.now())
            from .tasks import wake_issue

            wake_issue(issue_id)
        return
    if kind == "inspect":
        state = agents.inspect_work(run_id)
        if state == "running":
            report_work(run_id, agent_id, "started", {})
            return
        if state == "queued":
            return
        if state in ("failed", "completed"):
            # A completed external run without a validated result is ambiguous.
            # Never assume the PR exists or rerun a possible side effect.
            report_work(run_id, agent_id, "failed", {"summary": "Check the external run before retrying."})
            return
        if state != "missing":
            return
        # The adapter has no record. Retry exactly this UUID, never a new job.
    if not authorized(run_id, agent_id):
        return
    accepted = agents.dispatch_work(context["workspace_id"], context["project_id"], agent_id, run_id, context)
    if accepted:
        updated = live.filter(phase__in=(RunPhase.QUEUED, RunPhase.RUNNING)).update(accepted_at=timezone.now())
        # An operator may have stopped the job between authorization and acceptance.
        if not updated and live.filter(phase__in=[RunPhase.STOPPING, RunPhase.STOPPED]).exists():
            agents.cancel_work(run_id)


def _identity(run_id, agent_id):
    try:
        run_id, agent_id = UUID(str(run_id)), UUID(str(agent_id))
    except ValueError:
        return None
    return WorkRun.objects.filter(id=run_id, agent_id=agent_id).values_list("step_id", flat=True).first()


@transaction.atomic
def authorized(run_id, agent_id):
    issue_id = _identity(run_id, agent_id)
    if not issue_id:
        return False
    step, run = _locked(issue_id)
    if not run or str(run.id) != str(run_id) or run.phase == RunPhase.STOPPING:
        return False
    try:
        snapshot(step, run)
    except Hold:
        return False
    return True


def _changes_requested(step, run, current, data, summary):
    """Reopen only a completed, still-owned stage tied to the exact reviewed PR."""
    if step.key != "review" or step.role != "reviewer":
        raise ValidationError("Only the reviewer can return engineering work.")
    urls = [item["url"].rstrip("/") for item in current.payload["prs"] if item.get("head") and item.get("url")]
    linked = IssueLink.objects.filter(
        project=step.issue.project, workspace_id=step.issue.workspace_id, url__in=urls
    ).values("issue_id")
    targets = FlowStep.objects.filter(
        module=step.module,
        issue_id__in=linked,
        role="engineer",
        status=StepStatus.DELIVERED,
        issue__state__group=StateGroup.COMPLETED,
    ).exclude(agent_id=step.agent_id)
    if data.get("target"):
        targets = targets.filter(key=data["target"])
    target_ids = list(targets.values_list("issue_id", flat=True)[:2])
    if len(target_ids) != 1:
        raise ValidationError("Choose a single completed step with a matching PR.")
    # Do not wait for an engineer callback holding the other work item lock.
    if not Issue.objects.select_for_update(skip_locked=True).filter(id=target_ids[0]).first():
        raise ValidationError("That work item changed. Recheck before requesting changes.")
    target, running = _locked(target_ids[0])
    if (
        not target
        or running
        or not targets.filter(issue_id=target.issue_id).exists()
        or not in_scope(target)
        or not has_owner(target)
        or not active_agent(target)
    ):
        raise ValidationError("The original engineer no longer controls this work.")
    _return_to_todo(step, run.agent_id)
    recent = target.events.filter(action="change_request", created_at__gte=timezone.now() - timedelta(days=1))
    if recent.count() >= 2:
        return False
    _move(target, StateGroup.UNSTARTED, run.agent_id)
    record(target, "change_request", summary, run.agent_id)
    request_rework(target.issue_id, summary, run.agent_id)
    return True


def _apply_report(step, run, current, action, data, dedupe):
    summary = clean(data.get("summary"), limit=2000)
    actor = run.agent_id
    if data.get("changes_requested") and (action != "delivered" or step.role != "reviewer"):
        return False
    if action == "started":
        if run.phase == RunPhase.RUNNING:
            return True
        _move(step, StateGroup.STARTED, actor)
        run.phase = RunPhase.RUNNING
        run.accepted_at = timezone.now()
        step.status = StepStatus.RUNNING
        summary = "Started work."
    elif action == "failed":
        _return_to_todo(step, actor)
        run.phase = RunPhase.FAILED
        step.status = StepStatus.FAILED
        summary = summary or "The run stopped. A lead can inspect or resume it."
    elif run.phase != RunPhase.RUNNING or not summary:
        return False
    elif action in ("progress", "waiting"):
        blocking = action == "waiting"
        if data.get("blocked_by") and not blocking:
            raise ValidationError("Only a full stop should add a blocking relationship.")
        if data.get("questions"):
            ask_questions(step, data["questions"], blocking=blocking)
        if blocking:
            add_blockers(step, data.get("blocked_by", []))
            if not pending_questions(step) and not dependencies(step.issue)[0]:
                raise ValidationError("An unavailable answer or prerequisite must explain the wait.")
            _move(step, StateGroup.UNSTARTED, actor)
            run.phase = RunPhase.WAITING
            step.status = StepStatus.WAITING
    elif action == "delivered":
        if step.handoffs.filter(resolved_at__isnull=True, blocking=True).exists():
            return False
        if step.role == "engineer":
            attach_prs(step, data, current.payload["repositories"])
            _move(step, StateGroup.COMPLETED, actor)
        elif step.role == "reviewer":
            # A review report is evidence. It cannot approve QA, merge, or release.
            step.delivered_heads = current.heads
        else:
            return False
        run.phase = RunPhase.DELIVERED
        step.status = StepStatus.DELIVERED
        if data.get("changes_requested"):
            if _changes_requested(step, run, current, data, summary):
                step.status = StepStatus.WAITING
            else:
                step.status = StepStatus.FAILED
                summary = "Two changes already requested in 24 hours. A lead must review this. " + summary
    else:
        return False

    if data.get("checkpoint"):
        step.checkpoint = data["checkpoint"]
    if action != "started":
        step.summary = summary
    step.hold = ""
    step.save()
    run.next_check = timezone.now() + PROBE_AFTER
    run.save()
    record(step, action, summary, actor, run=run, dedupe=dedupe, publish=action in ("delivered", "waiting", "failed"))
    if action == "delivered":
        notify_delivery(step, run, summary)
    return True


@transaction.atomic
def _report(run_id, agent_id, action, data):
    issue_id = _identity(run_id, agent_id)
    if not issue_id:
        return False
    step, run = _locked(issue_id)
    dedupe = digest([str(run_id), action, data.get("event_id") or data])
    if not step:
        return False
    if Event.objects.filter(step=step, run_id=run_id, dedupe=dedupe).exists():
        return True
    if not run or str(run.id) != str(run_id) or run.phase == RunPhase.STOPPING:
        return False
    try:
        current = snapshot(step, run)
    except Hold as exc:
        _held(step, run, exc)
        from .tasks import wake_issue

        wake_issue(issue_id)
        return False
    return _apply_report(step, run, current, action, data, dedupe)


def report_work(run_id, agent_id, action, payload):
    """Accept a trusted adapter result only for the still-current assignment."""
    if action not in ("started", "progress", "waiting", "delivered", "failed"):
        return False
    serializer = Report(data=payload)
    if not serializer.is_valid():
        return False
    try:
        return _report(run_id, agent_id, action, serializer.validated_data)
    except ValidationError:
        # Invalid tool output cannot partially update the issue or handoffs.
        return False


def request_resolved(request_id):
    from plane.team.access import refresh
    from plane.team.agents import request_answer
    from .tasks import wake_issue

    # Reading the conversation is not an answer. Fetch it under the same
    # authorized identity before clearing this particular blocker.
    row = (
        Handoff.objects.select_related("step__issue__project")
        .filter(request_id=request_id, resolved_at__isnull=True)
        .first()
    )
    if not row or not in_scope(row.step) or not active_agent(row.step):
        return
    if request_answer(str(request_id), str(row.step.agent_id)) is None:
        return
    updated = Handoff.objects.filter(id=row.id, resolved_at__isnull=True).update(resolved_at=timezone.now())
    if updated:
        issue = row.step.issue
        refresh(issue.workspace_id, active_members(issue.project).values_list("member_id", flat=True))
        wake_issue(row.step_id)


@transaction.atomic
def request_rework(issue_id, reason, actor_id):
    """Team QA has reopened this same item. No global backlog scans or reassignments."""
    from .tasks import wake_issue

    step, run = _locked(issue_id)
    if not step or not step.role or step.status in STOPPED or not in_scope(step) or not has_owner(step):
        return
    if step.issue.state.group != StateGroup.UNSTARTED:
        return
    _stop(run)
    step.status = StepStatus.IDLE
    step.hold = ""
    step.summary = clean(reason, limit=2000)
    step.save(update_fields=["status", "summary", "hold", "updated_at"])
    record(step, "rework", step.summary, actor_id, run=run)
    wake_issue(issue_id)


def _takeover(step, actor_id):
    issue = step.issue
    if not has_owner(step):
        raise RevisionConflict("The assignee changed. Review the new assignment first.")
    IssueAssignee.objects.filter(issue=issue, assignee_id=step.agent_id).delete()
    assignment = IssueAssignee(
        project=issue.project,
        issue=issue,
        assignee_id=actor_id,
        created_by_id=actor_id,
        updated_by_id=actor_id,
    )
    assignment.save(disable_auto_set_user=True)
    _native_activity(
        issue,
        actor_id,
        {"assignee_ids": [str(step.agent_id)]},
        {"assignee_ids": [str(actor_id)]},
        track_assignees,
    )


@transaction.atomic
def control(issue_id, actor, action):
    from .access import can_control
    from .tasks import wake_issue

    step, run = _locked(issue_id)
    if not step or not in_scope(step):
        raise RevisionConflict("This step is unavailable.")
    membership = active_members(step.issue.project).filter(member=actor).first()
    if not membership or not can_control(step.issue.project, membership, step.module):
        from rest_framework.exceptions import PermissionDenied

        raise PermissionDenied()
    if action == "independent":
        if step.independent:
            raise RevisionConflict("This step is already independent.")
        step.independent = True
        summary = "Marked this an independent step. Existing blockers still apply."
    elif not step.role or step.status in (StepStatus.MANUAL, StepStatus.DELIVERED):
        raise RevisionConflict("A teammate controls this step.")
    elif action == "resume" and step.status in (StepStatus.PAUSED, StepStatus.FAILED):
        step.status = StepStatus.IDLE
        step.hold = ""
        summary = "Resumed automatic checks."
    elif action == "takeover":
        _stop(run)
        _takeover(step, actor.id)
        step.status = StepStatus.MANUAL
        step.hold = ""
        summary = "Took over this item."
    elif action in ("pause", "cancel") and step.status not in (StepStatus.CANCELLED, StepStatus.DELIVERED):
        _stop(run)
        _return_to_todo(step, actor.id)
        step.status = StepStatus.PAUSED if action == "pause" else StepStatus.CANCELLED
        step.hold = ""
        summary = "Paused automatic work." if action == "pause" else "Cancelled automatic work."
    else:
        raise RevisionConflict("The workflow changed. Refresh before acting.")
    step.save()
    record(step, action, summary, actor.id, run=run)
    wake_issue(issue_id)
