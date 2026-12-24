# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Durable work queue. Recovery never treats a broker acknowledgement as completion."""

import logging
import os
from datetime import timedelta
from uuid import uuid5

from celery import shared_task
from django.db import transaction
from django.utils.timezone import now

from . import agents, runtime
from .access import audience, refresh
from .inference import Invalid
from .models import Agent, Audit, Job, Participant, Room

log = logging.getLogger("plane.worker")
ACTIVE = ("pending", "running")
LEASE = timedelta(minutes=5)
MAX_RETRIES = 3


@shared_task(ignore_result=True)
def send_alert(alert_id):
    from .delivery import _deliver_alert

    _deliver_alert(alert_id)


@shared_task(ignore_result=True)
def deliver():
    from .delivery import deliver_pending
    from .native import sweep

    sweep()
    deliver_pending()


@shared_task(ignore_result=True)
def coordinate():
    from .coordination import sweep

    sweep()


@shared_task(ignore_result=True)
def expire_typing(room_id):
    room = Room.objects.filter(pk=room_id).first()
    if room and Participant.objects.filter(room=room, typing_until__lte=now()).update(typing_until=None):
        refresh(room.workspace_id, audience(room), signal="team:typing")


@shared_task(ignore_result=True)
def resume(request_id):
    from plane.teamflow.engine import request_resolved

    request_resolved(request_id)


@shared_task(ignore_result=True)
def reconcile():
    due = Job.objects.filter(status__in=ACTIVE, due__lte=now()).order_by("due", "created_at")
    for key in due.values_list("pk", flat=True)[:80]:
        agents.enqueue(key)


def _refresh(job):
    if job.message_id:
        room = job.message.room
        refresh(room.workspace_id, audience(room))


def _audit(job, action, **detail):
    profile = job.agent.profile
    Audit.objects.create(
        workspace_id=profile.workspace_id,
        actor_id=profile.user_id,
        action=action,
        target=job.id,
        detail={"kind": job.kind, "attempt": job.attempts, **detail},
    )


@transaction.atomic
def claim(key):
    """Lock in agent then job order. The attempt number fences stale worker results."""
    owner = Job.objects.filter(pk=key, status__in=ACTIVE, due__lte=now()).values_list("agent_id", flat=True).first()
    if not owner:
        return None
    agent = Agent.objects.select_for_update().get(id=owner)
    job = Job.objects.select_for_update().filter(pk=key, status__in=ACTIVE, due__lte=now()).first()
    if not job:
        return None
    other = Job.objects.filter(agent=agent, status__in=ACTIVE).exclude(pk=key)
    if agent.paused or not agent.concurrency or not agent.daily_limit:
        job.status = "cancelled"
        job.updated_at = now()
        job.context = {}
        job.result = {}
        job.save()
        _audit(job, "agent_cancelled")
        _refresh(job)
        return None
    if other.filter(status="running", due__gt=now()).count() >= agent.concurrency:
        return None
    if job.message_id and other.filter(message__room=job.message.room, message_id__lt=job.message_id).exists():
        return None
    if job.status == "running":
        job.result["retries"] = job.result.get("retries", 0) + 1
    job.attempts += 1
    job.updated_at = now()
    job.status = "running"
    job.due = job.updated_at + LEASE
    job.external_id = str(uuid5(job.id, str(job.result.get("turn", 0))))
    job.save()
    _audit(job, "agent_claimed", operation=job.external_id)
    _refresh(job)
    return job


@transaction.atomic
def finish(job, status, outcome=None, delay=0):
    current = Job.objects.select_for_update().filter(pk=job.pk, attempts=job.attempts, status="running").first()
    if not current:
        return
    current.status = status
    current.updated_at = now()
    current.due = current.updated_at + timedelta(seconds=delay)
    current.result = outcome or {}
    if status != "pending":
        current.context = {}
    current.save()
    _audit(current, "agent_" + status, reason=current.result.get("reason", ""))
    _refresh(current)
    if current.kind == "qa" and status == "completed":
        from plane.teamqa.tasks import synchronize_review

        # The default queue rechecks linked revisions before using the completed proposal.
        transaction.on_commit(lambda: synchronize_review.delay(str(current.issue_id)), robust=True)
    if status == "pending":
        agents.enqueue(current.pk, delay)
    if current.message_id and status != "pending":
        next_job = (
            Job.objects.filter(agent_id=current.agent_id, message__room=current.message.room, status="pending")
            .order_by("message_id")
            .first()
        )
        if next_job:
            agents.enqueue(next_job.id)


def fail(job, reason):
    if job.kind == "work" and runtime.permitted(job):
        from plane.teamflow.engine import report_work

        report_work(
            job.key[4:],
            str(job.agent.profile.user_id),
            "failed",
            {"summary": "Work stopped. A lead can inspect the run and resume it. " + reason},
        )
    finish(job, "failed", {"reason": reason})


@shared_task(
    ignore_result=True,
    acks_late=True,
    reject_on_worker_lost=True,
    queue=os.getenv("TEAM_EXECUTION_QUEUE", "celery"),
    soft_time_limit=240,
    time_limit=270,
)
def execute(job_id):
    job = claim(job_id)
    if not job:
        return
    try:
        if job.result.get("retries", 0) > MAX_RETRIES or job.attempts > runtime.MAX_TURNS + MAX_RETRIES:
            fail(job, "The execution limit was reached.")
            return
        if job.result.get("turn", 0) >= runtime.MAX_TURNS:
            fail(job, "The execution limit was reached.")
            return
        complete, result = runtime.perform(job)
        if not complete:
            result.update(turn=job.result.get("turn", 0) + 1, retries=0)
        status = "completed" if complete else "pending"
        if result.get("outcome") == "failed":
            status = "failed"
        finish(job, status, result)
    except runtime.Stale:
        finish(job, "cancelled")
    except Invalid:
        fail(job, "The response did not meet the task requirements.")
    except Exception as exc:
        # Keep errors observable without persisting prompts, user content or upstream bodies.
        log.warning("Team job %s encountered %s.", job.pk, type(exc).__name__)
        retries = job.result.get("retries", 0) + 1
        if retries > MAX_RETRIES:
            fail(job, "The service was unavailable after retries.")
        else:
            job.result["retries"] = retries
            finish(job, "pending", job.result, delay=15 * 2 ** (retries - 1))
