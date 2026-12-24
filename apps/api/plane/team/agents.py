# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Plane owns the audience, pending questions, deduplication and work authorization.

The inference service sees a single authorized context. It has no implicit tool grants.
"""

import os
from datetime import timedelta
from uuid import uuid5, NAMESPACE_URL

from django.db import transaction
from django.utils.timezone import now

from plane.db.models import Issue
from .access import active, audience, projects, uid, visible_rooms
from .models import Agent, Job, Message, Request, Room


def enabled():
    return os.getenv("TEAM_INFERENCE_ENABLED") == "1" or bool(
        os.getenv("TEAM_INFERENCE_URL") and os.getenv("TEAM_INFERENCE_SECRET")
    )


def eligible(workspace_id, project_id=None):
    allowed = active(workspace_id)
    query = Agent.objects.filter(
        profile__workspace_id=workspace_id,
        profile__user__is_bot=True,
        paused=False,
        profile__user_id__in=allowed.values("member_id"),
        owner_id__in=allowed.filter(member__is_bot=False, role=20).values("member_id"),
    ).select_related("profile__user")
    if project_id:
        query = query.filter(
            projects=project_id,
            profile__user_id__in=projects(workspace_id).filter(project_id=project_id).values("member_id"),
        )
    return query


def agent_for(workspace_id, project_id, role):
    if not enabled():
        return None
    capability = {"engineer": "work", "reviewer": "review", "qa": "qa"}.get(role, "coordinate")
    matches = list(eligible(workspace_id, project_id).filter(role=role, permissions__contains=[capability])[:2])
    return matches[0].profile.user if len(matches) == 1 else None


def group(workspace_id, project_id, role):
    return Room.objects.filter(workspace_id=workspace_id, project_id=project_id, kind="group", purpose=role).first()


def group_users(workspace_id, project_id, role):
    room = group(workspace_id, project_id, role)
    return list(audience(room)) if room else []


def nonce(key):
    return uuid5(NAMESPACE_URL, "plane.team/" + str(key))


@transaction.atomic
def post_group(workspace_id, project_id, role, text, issue_id, key):
    from .messages import posted

    room = group(workspace_id, project_id, role)
    user = agent_for(workspace_id, project_id, role)
    if not room or not user or user.id not in audience(room):
        return False
    item = Issue.issue_objects.get(workspace_id=workspace_id, project_id=project_id, pk=issue_id)
    msg, created = Message.objects.get_or_create(
        room=room, author=user, client_id=nonce(key), defaults={"text": text, "item": item}
    )
    if created:
        posted(msg, silent=True)
    return True


@transaction.atomic
def ask(workspace_id, project_id, agent_id, recipient_id, text, issue_id, kind="question", key=None):
    from .messages import posted

    ws, agent, recipient, project_id = map(uid, (workspace_id, agent_id, recipient_id, project_id))
    if not eligible(ws, project_id).filter(profile__user_id=agent, permissions__contains=["coordinate"]).exists():
        return None
    if recipient == agent or not projects(ws).filter(project_id=project_id, member_id=recipient).exists():
        return None
    issue = Issue.issue_objects.get(workspace_id=ws, project_id=project_id, pk=issue_id)
    # Pin work requests to the project so a departure removes access to this context.
    identity = f"work:{project_id}:" + ":".join(sorted(map(str, (agent, recipient))))
    room, _ = Room.objects.get_or_create(
        workspace_id=ws,
        identity=identity,
        defaults={"project_id": project_id, "creator_id": agent, "kind": "direct", "purpose": "work"},
    )
    for member in (agent, recipient):
        room.participants.get_or_create(user_id=member)
    msg, created = Message.objects.get_or_create(
        room=room,
        author_id=agent,
        client_id=nonce(key or f"{issue.pk}:{kind}:{text}"),
        defaults={"text": text, "item": issue},
    )
    question, _ = Request.objects.get_or_create(
        message=msg, defaults={"issue": issue, "recipient_id": recipient, "kind": kind}
    )
    if created:
        posted(msg, depth=1)
    return str(question.id)


def request_answer(request_id, agent_id):
    row = (
        Request.objects.filter(pk=request_id, message__deleted=False, resolved_at__isnull=False)
        .select_related("message__room", "issue")
        .first()
    )
    if not row:
        return None
    room = row.message.room
    sender = row.message.author_id
    routed = sender != uid(agent_id)
    if routed:
        from plane.teamflow.models import Handoff

        if row.kind != "asset" or not row.issue_id or not room.project_id or room.purpose != "work":
            return None
        if not Handoff.objects.filter(
            request_id=row.id,
            step__issue_id=row.issue_id,
            step__agent_id=agent_id,
            recipient_id=row.recipient_id,
            kind="asset",
        ).exists():
            return None
        coordinator = agent_for(room.workspace_id, room.project_id, "asset")
        if not coordinator or coordinator.id != sender or row.recipient_id not in audience(room):
            return None
        if (
            not eligible(room.workspace_id, room.project_id)
            .filter(profile__user_id=agent_id, permissions__contains=["coordinate"])
            .exists()
        ):
            return None
    if not visible_rooms(room.workspace_id, sender).filter(pk=room.pk).exists():
        return None
    if row.issue_id and (row.issue.deleted_at or row.issue.project_id != room.project_id):
        return None
    uploads = (
        Message.objects.filter(room=room, parent=row.message, author_id=row.recipient_id, deleted=False)
        .order_by("-id")
        .values_list("files__name", "files__id")
    )
    if routed:
        versions = [f"{name} (version {str(file_id)[:8]})" for name, file_id in uploads if name and file_id]
        return ("Attached: " + ", ".join(versions[:8]))[:1200] if versions else None
    names = [name for name, _ in uploads if name]
    if row.kind == "asset" and not names:
        return None
    return (row.answer + ("\nAttached: " + ", ".join(names[:8]) if names else ""))[:4000]


def enqueue(job_id, countdown=0):
    from .tasks import execute

    transaction.on_commit(lambda: execute.apply_async(args=[str(job_id)], countdown=countdown), robust=True)


@transaction.atomic
def submit(agent, key, kind, project_id=None, issue_id=None, context=None, message=None, depth=0):
    if not enabled() or not agent:
        return None
    current = Agent.objects.select_for_update().get(pk=agent.pk)
    existing = Job.objects.filter(key=key, agent=current).first()
    if existing:
        return existing
    if current.paused or not current.concurrency or not current.daily_limit:
        return None
    jobs = Job.objects.filter(agent=current)
    if jobs.filter(created_at__gte=now() - timedelta(days=1)).count() >= current.daily_limit:
        return None
    if (
        kind in ("work", "linked_review", "preparation")
        and jobs.filter(status__in=["pending", "running"]).count() >= current.concurrency
    ):
        return None
    job = Job.objects.create(
        agent=current,
        key=key,
        kind=kind,
        context=context or {},
        project_id=project_id,
        issue_id=issue_id,
        message=message,
        depth=depth,
    )
    enqueue(job.id)
    return job


def enqueue_replies(message, agents, depth):
    if not enabled():
        return
    room = message.room
    for agent in eligible(room.workspace_id, room.project_id).filter(
        profile__user_id__in=agents, permissions__contains=["chat"]
    ):
        # Never bounce between two automated users without an assigned question.
        if (
            message.author.is_bot
            and not Request.objects.filter(message=message, recipient_id=agent.profile.user_id).exists()
        ):
            continue
        submit(
            agent,
            f"message:{message.pk}:{agent.pk}",
            "reply",
            room.project_id,
            room.issue_id,
            {"version": message.edited_at.isoformat() if message.edited_at else None},
            message,
            depth,
        )


def prepare_review(issue_id, context, key):
    issue = Issue.issue_objects.filter(pk=issue_id).first()
    if not issue:
        return None
    agent = eligible(issue.workspace_id, issue.project_id).filter(role="qa", permissions__contains=["qa"]).first()
    job = submit(agent, key, "qa", issue.project_id, issue.pk, context)
    return job.result if job and job.status == "completed" else None


def dispatch_work(workspace_id, project_id, agent_id, run_id, context):
    agent = eligible(workspace_id, project_id).filter(profile__user_id=agent_id).first()
    if not agent or ("work" if agent.role == "engineer" else "review") not in agent.permissions:
        return False
    return bool(submit(agent, "run:" + str(run_id), "work", project_id, context["issue_id"], context))


def inspect_work(run_id):
    status = Job.objects.filter(key="run:" + str(run_id)).values_list("status", flat=True).first()
    return {"pending": "queued", "cancelled": "failed"}.get(status, status or "missing")


def cancel_work(run_id):
    Job.objects.filter(key="run:" + str(run_id), status__in=["pending", "running"]).update(
        status="cancelled", updated_at=now(), context={}, result={}
    )
    return True


def allowed(job):
    ws, actor = job.agent.profile.workspace_id, job.agent.profile.user_id
    agent = eligible(ws, job.project_id).filter(pk=job.agent_id).first()
    if not agent or not enabled():
        return False
    if job.kind in ("linked_review", "preparation"):
        from . import linked_reviews, preparation
        from .coordination import _coordinate, _private_ids

        worker = linked_reviews if job.kind == "linked_review" else preparation
        return (
            "coordinate" in agent.permissions and job.project_id not in _private_ids()
            and _coordinate(job.project_id) and worker.allowed(job)
        )
    if job.kind == "work":
        from plane.teamflow.engine import authorized

        capability = "work" if agent.role == "engineer" else "review"
        return capability in agent.permissions and authorized(job.key[4:], str(actor))
    if job.kind == "reply":
        msg = job.message
        if not msg or msg.deleted or "chat" not in agent.permissions:
            return False
        if (msg.edited_at.isoformat() if msg.edited_at else None) != job.context.get("version"):
            return False
        if not visible_rooms(ws, actor).filter(pk=msg.room_id).exists() or msg.author_id not in audience(msg.room):
            return False
        if not job.project_id:
            return agent.projects.filter(
                pk__in=projects(ws).filter(member_id=msg.author_id).values("project_id")
            ).exists()
        return True
    if job.kind == "qa":
        from plane.teamqa.models import Build
        from plane.teamqa.access import pause_reason

        build = (
            Build.objects.filter(
                pk=job.key[3:],
                review_id=job.issue_id,
                review__project_id=job.project_id,
                superseded_at=None,
                approved_at=None,
            )
            .select_related("review")
            .first()
        )
        return bool(build and "qa" in agent.permissions and not pause_reason(build.review))
    return False
