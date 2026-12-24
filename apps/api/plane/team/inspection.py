# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Agent history follows the same audience rules as the underlying project or room."""

from datetime import timedelta

from django.db import transaction
from django.db.models import Case, CharField, Count, F, Q, Value, When
from django.utils.timezone import now
from rest_framework.exceptions import NotFound, PermissionDenied, ValidationError
from rest_framework.response import Response

from plane.db.models.project import ROLE

from .access import TeamView, active, projects, refresh, visible_rooms
from .models import Agent, Audit, Job

LIMITS = {"daily_limit": 100, "concurrency": 4}
PERMISSIONS = ("chat", "coordinate", "work", "review", "qa")
STATUSES = ("pending", "running", "completed", "failed", "cancelled")
# Match only generic worker failure classes. Provider output, even result.reason,
# must never be copied into a response.
FAILURES = {
    "The execution limit was reached.": "execution_limit",
    "The response did not meet the task requirements.": "invalid_response",
    "The service was unavailable after retries.": "unavailable",
}


def _scope(workspace_id, user_id, viewer_id, *, lock=False):
    agents = Agent.objects.filter(
        profile__workspace_id=workspace_id,
        profile__user_id=user_id,
        profile__user__is_bot=True,
        profile__user_id__in=active(workspace_id).values("member_id"),
    )
    if lock:
        agents = agents.select_for_update(of=("self",))
    agent = agents.first()
    if not agent:
        raise NotFound("Agent unavailable.")
    members = projects(workspace_id)
    shared = list(
        agent.projects.filter(pk__in=members.filter(member_id=viewer_id).values("project_id"))
        .filter(pk__in=members.filter(member_id=user_id).values("project_id"))
        .values_list("id", flat=True)
    )
    if not shared:
        raise NotFound("Agent unavailable.")
    return agent, shared


def _jobs(workspace_id, viewer_id, user_id, agent, shared):
    # A project grant alone never unlocks a reply, even for the workspace
    # administrator or agent owner. Apply this predicate before counting or
    # limiting rows so hidden work cannot be inferred from either result.
    work = Q(
        kind__in=["work", "qa", "preparation", "linked_review"],
        message_id=None,
        project_id__in=shared,
        issue__workspace_id=workspace_id,
        issue__project_id=F("project_id"),
        issue__deleted_at__isnull=True,
        issue__archived_at__isnull=True,
        issue__is_draft=False,
        issue__state__deleted_at__isnull=True,
    ) & ~Q(issue__state__group="triage")
    room = (
        Q(
            kind="reply",
            message__deleted=False,
            message__room_id__in=visible_rooms(workspace_id, viewer_id).values("id"),
        )
        & Q(message__room_id__in=visible_rooms(workspace_id, user_id).values("id"))
        & (
            Q(project_id=None, message__room__project_id=None)
            | Q(project_id__in=shared, message__room__project_id=F("project_id"))
        )
        & (Q(issue_id=None, message__room__issue_id=None) | Q(issue_id=F("message__room__issue_id")))
    )
    return Job.objects.filter(work | room, agent=agent, status__in=STATUSES)


def _entries(jobs, current):
    failure = Case(
        *[When(status="failed", result__reason=reason, then=Value(code)) for reason, code in FAILURES.items()],
        default=Value(None),
        output_field=CharField(),
    )
    rows = (
        jobs.annotate(
            priority=Case(When(status__in=["pending", "running"], then=Value(0)), default=Value(1)),
            failure=failure,
            waiting=Case(
                When(kind="work", status="completed", result__outcome="waiting", then=Value(True)),
                default=Value(False),
            ),
        )
        .order_by("priority", "-updated_at", "-id")
        .values(
            "id",
            "kind",
            "status",
            "updated_at",
            "due",
            "failure",
            "waiting",
            "project__identifier",
            "issue__sequence_id",
            "message__room_id",
        )[:12]
    )
    result = []
    for row in rows:
        entry = {key: row[key] for key in ("id", "kind", "status", "updated_at")}
        if row["waiting"]:
            entry["status"] = "waiting"
        if row["kind"] == "reply":
            entry["room_id"] = row["message__room_id"]
        else:
            entry["identifier"] = f"{row['project__identifier']}-{row['issue__sequence_id']}"
        if row["status"] == "running":
            entry["working_since"] = row["updated_at"]
            entry["lease_until"] = row["due"]
        if row["status"] == "pending" and row["due"] > current:
            entry["retry_at"] = row["due"]
        if row["failure"]:
            entry["failure"] = row["failure"]
        result.append(entry)
    return result


def _audit(workspace_id, agent):
    actors = active(workspace_id).filter(member__is_bot=False).values("member_id")
    rows = (
        Audit.objects.filter(
            workspace_id=workspace_id, target=str(agent.pk), action__in=["agent_settings", "agent_limits"]
        )
        .annotate(
            actor_name=Case(
                When(actor_id__in=actors, then=F("actor__display_name")),
                default=Value(None),
                output_field=CharField(),
            )
        )
        .order_by("-created_at", "-id")
        .values("id", "created_at", "action", "actor_name", "detail")[:10]
    )
    result = []
    for row in rows:
        detail = row.pop("detail")
        if not isinstance(detail, dict):
            continue
        if row["action"] == "agent_settings":
            if type(detail.get("paused")) is bool:
                row["paused"] = detail["paused"]
            grants = detail.get("permissions")
            if isinstance(grants, list):
                row["permissions"] = [key for key in PERMISSIONS if key in grants]
        else:
            for key in LIMITS:
                if type(detail.get(key)) is int:
                    row[key] = detail[key]
        result.append(row)
    return result


def _activity(workspace_id, viewer, user_id, agent, shared, *, admin):
    current = now()
    jobs = _jobs(workspace_id, viewer.id, user_id, agent, shared)
    data = {
        "entries": _entries(jobs, current),
        "counts": jobs.filter(created_at__gte=current - timedelta(days=1)).aggregate(
            total=Count("pk"),
            failed=Count("pk", filter=Q(status="failed")),
        ),
    }
    if admin:
        data["limits"] = {key: getattr(agent, key) for key in LIMITS}
        data["maximum"] = LIMITS
        data["audit"] = _audit(workspace_id, agent)
    return data


def _validated(data):
    keys = set(data) - {"expected"}
    if not keys or not keys.issubset(LIMITS):
        raise ValidationError({"detail": "Choose a daily or concurrent job limit."})
    for key in keys:
        if type(data[key]) is not int or not 1 <= data[key] <= LIMITS[key]:
            label = "Daily jobs" if key == "daily_limit" else "Concurrent jobs"
            raise ValidationError({"detail": f"{label} must be a whole number from 1 to {LIMITS[key]}."})
    return {key: data[key] for key in keys}


class AgentActivityView(TeamView):
    def get(self, request, slug, user_id):
        agent, shared = _scope(self.workspace.pk, user_id, request.user.pk)
        admin = self.membership.role == ROLE.ADMIN.value and not request.user.is_bot
        return Response(_activity(self.workspace.pk, request.user, user_id, agent, shared, admin=admin))

    @transaction.atomic
    def post(self, request, slug, user_id):
        ws = self.workspace.pk
        admins = active(ws).filter(role=ROLE.ADMIN.value, member__is_bot=False)
        if request.user.is_bot or not admins.select_for_update(of=("self",)).filter(member=request.user).first():
            raise PermissionDenied("Workspace administrator access required.")
        changes = _validated(request.data)
        agent, shared = _scope(ws, user_id, request.user.pk, lock=True)
        if "expected" in request.data:
            expected = request.data["expected"]
            if not isinstance(expected, dict) or any(
                type(expected.get(key)) is not int or expected[key] != getattr(agent, key) for key in changes
            ):
                return Response({"detail": "The limits changed. Refresh and review them before saving."}, status=409)
        if any(value != getattr(agent, key) for key, value in changes.items()):
            before = {key: getattr(agent, key) for key in changes}
            for key, value in changes.items():
                setattr(agent, key, value)
            agent.save(update_fields=list(changes))
            Audit.objects.create(
                workspace_id=ws,
                actor=request.user,
                target=str(agent.pk),
                action="agent_limits",
                detail={"before": before, **changes},
            )
            refresh(ws, admins.values_list("member_id", flat=True))
        return Response(_activity(ws, request.user, user_id, agent, shared, admin=True))
