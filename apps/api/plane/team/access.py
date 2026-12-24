# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""All views and delivery paths evaluate current membership, including soft deletes."""

import logging
from uuid import UUID

from django.db import transaction
from django.db.models import F, Q
from rest_framework.exceptions import PermissionDenied, ValidationError

from plane.app.views.base import BaseAPIView
from plane.db.models import ProjectMember, WorkspaceMember
from plane.db.models.project import ROLE
from plane.settings.redis import redis_instance

from .models import Room

log = logging.getLogger("plane.worker")


def uid(value):
    try:
        return UUID(str(value))
    except (ValueError, TypeError, AttributeError):
        raise ValidationError({"detail": "Invalid identifier."})


def active(workspace_id):
    return WorkspaceMember.objects.filter(
        workspace_id=workspace_id,
        workspace__deleted_at__isnull=True,
        is_active=True,
        member__is_active=True,
        role__gte=ROLE.MEMBER.value,
    )


def projects(workspace_id):
    return ProjectMember.objects.filter(
        workspace_id=workspace_id,
        project__workspace_id=workspace_id,
        project__deleted_at__isnull=True,
        project__archived_at__isnull=True,
        role__gte=ROLE.MEMBER.value,
        is_active=True,
        member_id__in=active(workspace_id).values("member_id"),
    )


def project_ids(workspace_id, user_id):
    return list(projects(workspace_id).filter(member_id=user_id).values_list("project_id", flat=True))


def visible_rooms(workspace_id, user_id):
    if not active(workspace_id).filter(member_id=user_id).exists():
        return Room.objects.none()
    accessible = projects(workspace_id).filter(member_id=user_id).values("project_id")
    return (
        Room.objects.filter(workspace_id=workspace_id)
        .filter(
            Q(project_id__isnull=True) | Q(project_id__in=accessible),
            Q(issue_id__isnull=True)
            | Q(
                issue__project_id=F("project_id"),
                issue__deleted_at__isnull=True,
                issue__archived_at__isnull=True,
                issue__workspace_id=workspace_id,
                issue__is_draft=False,
            ),
        )
        .exclude(issue__state__group="triage")
        .filter(
            Q(kind__in=["direct", "group"], participants__user_id=user_id)
            | Q(kind__in=["issue", "project"], project_id__in=accessible)
        )
        .distinct()
    )


def audience(room):
    if room.kind in ("direct", "group"):
        recipients = active(room.workspace_id).filter(member_id__in=room.participants.values("user_id"))
        if room.project_id:
            recipients = recipients.filter(
                member_id__in=projects(room.workspace_id).filter(project_id=room.project_id).values("member_id")
            )
        return set(recipients.values_list("member_id", flat=True))
    return set(projects(room.workspace_id).filter(project_id=room.project_id).values_list("member_id", flat=True))


STAGE_TITLES = {"Review", "Coding", "Planning", "Assets", "Modeling", "Investigation", "RES Integration"}


def item(issue, *, module_name=None):
    if not issue:
        return None
    name = issue.name
    if name in STAGE_TITLES:
        module = (
            module_name
            if module_name is not None
            else (
                issue.issue_module.filter(
                    module__deleted_at__isnull=True,
                    module__archived_at__isnull=True,
                    module__project_id=issue.project_id,
                )
                .values_list("module__name", flat=True)
                .first()
            )
        )
        if module:
            name = f"{module} · {name}"
    return {
        "id": str(issue.id),
        "name": name,
        "identifier": f"{issue.project.identifier}-{issue.sequence_id}",
        "project_id": str(issue.project_id),
        "state": issue.state.name if issue.state else "",
    }


def channel(workspace_id, user_id):
    return f"team:{workspace_id}:{user_id}"


def refresh(workspace_id, user_ids, *, signal="team:refresh"):
    # Signals are invalidations only. Never publish room IDs or message data.
    if signal not in ("team:read", "team:typing", "team:chat"):
        signal = "team:refresh"
    recipients = set(user_ids)

    def publish():
        try:
            pipe = redis_instance().pipeline(transaction=False)
            for recipient in recipients:
                pipe.publish(channel(workspace_id, recipient), signal)
            pipe.execute()
        except Exception:
            log.warning("Team refresh unavailable, data remains available on reconnect.")

    transaction.on_commit(publish, robust=True)


class TeamView(BaseAPIView):
    minimum_workspace_role = ROLE.MEMBER.value

    def initial(self, request, *args, **kwargs):
        super().initial(request, *args, **kwargs)
        self.membership = (
            WorkspaceMember.objects.select_related("workspace")
            .filter(
                workspace__slug=kwargs["slug"],
                workspace__deleted_at__isnull=True,
                member=request.user,
                member__is_active=True,
                is_active=True,
                role__gte=self.minimum_workspace_role,
            )
            .first()
        )
        if not self.membership:
            raise PermissionDenied("Team membership required.")
        self.workspace = self.membership.workspace
        if request.method == "POST" and not isinstance(request.data, dict):
            raise ValidationError({"detail": "Expected an object."})

    def finalize_response(self, request, response, *args, **kwargs):
        response = super().finalize_response(request, response, *args, **kwargs)
        response["Cache-Control"] = "private, no-store"
        return response
