# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Conversation audience is computed from the current workspace, never the sender's cache."""

from collections import defaultdict
from datetime import timedelta
from uuid import uuid4

from django.db import transaction
from django.db.models import Count, F, OuterRef, Subquery
from django.shortcuts import get_object_or_404
from django.utils.timezone import now
from rest_framework.exceptions import PermissionDenied, ValidationError
from rest_framework.response import Response

from plane.db.models import Issue, ModuleIssue, Project
from plane.db.models.project import ROLE
from plane.settings.redis import redis_instance

from .access import (
    STAGE_TITLES, TeamView, active, audience, channel, item, project_ids, projects, refresh, uid, visible_rooms,
)
from .models import Agent, Alert, Audit, Job, Message, Participant, Profile, Request, Room


def invalid(detail):
    raise ValidationError({"detail": detail})


def string(data, key, limit, required=False):
    value = data.get(key, "")
    if not isinstance(value, str) or len(value) > limit or "\0" in value or (required and not value.strip()):
        invalid(f"Provide a valid {key} up to {limit} characters.")
    return value.strip()


def ids(data, key, limit=100):
    values = data.getlist(key) if hasattr(data, "getlist") else data.get(key, [])
    if not isinstance(values, list) or len(values) > limit:
        invalid(f"Choose up to {limit} {key}.")
    return set(map(uid, values))


def scope(ws, user, key, lock=False):
    allowed = visible_rooms(ws, user)
    rooms = Room.objects.filter(id__in=allowed.values("id"))
    return get_object_or_404(rooms.select_for_update() if lock else rooms, pk=key)


def checked_members(ws, users, actor, project=None):
    members = active(ws).filter(member_id__in=users)
    available = set(members.values_list("member_id", flat=True))
    bots = set(members.filter(member__is_bot=True).values_list("member_id", flat=True))
    if project:
        available &= set(projects(ws).filter(project_id=project).values_list("member_id", flat=True))
    if bots:
        configured = Agent.objects.filter(
            profile__workspace_id=ws,
            profile__user_id__in=bots,
            projects__in=[project] if project else project_ids(ws, actor),
        )
        if set(configured.values_list("profile__user_id", flat=True)) != bots:
            raise PermissionDenied("Teammate unavailable.")
    if available != users:
        raise PermissionDenied("Choose current members of this conversation's workspace and project.")
    return available


@transaction.atomic
def create_room(ws, actor, data):
    kind = data.get("kind")
    if kind not in ("direct", "group", "project", "issue"):
        invalid("Choose a conversation type.")
    users = ids(data, "members") | {actor}
    project = issue = identity = None
    name = ""
    if kind in ("project", "issue") or (kind == "group" and data.get("project_id")):
        project = uid(data.get("project_id"))
        if project not in project_ids(ws, actor):
            raise PermissionDenied()
    if kind in ("project", "issue"):
        if kind == "issue":
            issue = get_object_or_404(
                Issue.issue_objects.filter(workspace_id=ws, project_id=project), id=uid(data.get("issue_id"))
            )
        identity = f"{kind}:{project}:{issue.pk if issue else ''}"
        users = {actor}
    else:
        if len(users) < 2 or (kind == "direct" and len(users) != 2):
            invalid("Choose a teammate.")
        checked_members(ws, users, actor, project)
        if kind == "direct":
            identity = "direct:" + ":".join(sorted(map(str, users)))
        else:
            name = string(data, "name", 140, True)
            identity = "group:" + str(uuid4())
    room, created = Room.objects.get_or_create(
        workspace_id=ws,
        identity=identity,
        defaults={"creator_id": actor, "project_id": project, "issue": issue, "kind": kind, "name": name},
    )
    if created or kind in ("issue", "project"):
        Participant.objects.bulk_create([Participant(room=room, user_id=u) for u in users], ignore_conflicts=True)
    if created:
        Audit.objects.create(
            workspace_id=ws,
            actor_id=actor,
            action="create_room",
            target=room.id,
            detail={"members": sorted(map(str, users))},
        )
        refresh(ws, audience(room))
    return room


def _can_manage(room, user, admin):
    # A configured roster can confer project QA permissions. Its original owner
    # must still be an active administrator and have access to the room.
    return room.kind == "group" and room.creator_id == user and (not room.purpose or admin)


def serialize_rooms(ws, user, rooms, profile=None):
    from .feed import _sidebar_block

    if profile is None:
        profile = Profile.objects.filter(workspace_id=ws, user_id=user).only("preferences").first()
    contact_pins = set(_sidebar_block(profile).get("pins", []))
    participants = defaultdict(dict)
    working = defaultdict(list)
    members = defaultdict(set)
    latest = Message.objects.filter(room=OuterRef("pk"), deleted=False).order_by("-id")
    rooms = list(
        rooms.select_related("project", "issue__project", "issue__state")
        .only(
            "id", "project__name", "issue__name", "issue__sequence_id", "issue__project__identifier",
            "issue__state__name", "name", "purpose", "creator_id", "kind", "updated_at",
        )
        .annotate(last_text=Subquery(latest.values("text")[:1]), last_message_id=Subquery(latest.values("id")[:1]))
        .order_by("-updated_at")
    )
    if not rooms:
        return []
    admin = (
        any(r.purpose and r.creator_id == user for r in rooms)
        and active(ws).filter(member_id=user, role=ROLE.ADMIN.value, member__is_bot=False).exists()
    )
    # Match item()'s newest active module, without querying once per stage room.
    stage_ids = {r.issue_id for r in rooms if r.kind == "issue" and r.issue.name in STAGE_TITLES}
    module_names = dict(
        ModuleIssue.objects.filter(
            issue_id__in=stage_ids,
            module__deleted_at=None,
            module__archived_at=None,
            module__project_id=F("issue__project_id"),
        )
        .order_by("issue_id", "-created_at")
        .distinct("issue_id")
        .values_list("issue_id", "module__name")
    )
    keys = [r.pk for r in rooms]
    users = dict(active(ws).values_list("member_id", "member__display_name"))
    for pid, mid in (
        projects(ws)
        .filter(project_id__in={r.project_id for r in rooms if r.project_id})
        .values_list("project_id", "member_id")
    ):
        members[pid].add(mid)
    for p in Participant.objects.filter(room_id__in=keys, user_id__in=users.keys()):
        participants[p.room_id][p.user_id] = p
    for room_id, who in (
        Job.objects.filter(
            message__room_id__in=keys, status__in=["pending", "running"], updated_at__gte=now() - timedelta(minutes=10)
        )
        .values_list("message__room_id", "agent__profile__user_id")
        .distinct()
    ):
        working[room_id].append(str(who))
    from django.db.models.functions import Coalesce

    read = Participant.objects.filter(room_id=OuterRef("room_id"), user_id=user).values("read")[:1]
    counts = dict(
        Message.objects.filter(
            room_id__in=keys,
            deleted=False,
            id__gt=Coalesce(Subquery(read), 0, output_field=Message._meta.get_field("id")),
        )
        .exclude(author_id=user)
        .values("room_id")
        .annotate(total=Count("id"))
        .values_list("room_id", "total")
    )
    result = []
    for room in rooms:
        joined = participants[room.id]
        mine = joined.get(user)
        others = set(joined) if room.kind in ("direct", "group") else members[room.project_id]
        if room.project_id:
            others &= members[room.project_id]
        name = room.name
        if room.kind == "direct":
            name = next((users[u] for u in others if u != user), "Former member")
        if room.kind == "project":
            name = room.project.name
        if room.kind == "issue":
            name = item(room.issue, module_name=module_names.get(room.issue_id, ""))["name"]
        result.append(
            {
                "id": room.id,
                "kind": room.kind,
                "name": name,
                "members": sorted(map(str, others)),
                "project_id": room.project_id,
                "purpose": room.purpose,
                "can_manage": _can_manage(room, user, admin),
                "issue_id": room.issue_id,
                "pinned": bool(mine and mine.pinned)
                or (room.kind == "direct" and any(str(u) in contact_pins for u in others if u != user)),
                "muted": bool(mine and mine.muted),
                "unread": counts.get(room.id, 0),
                "read_position": mine.read if mine else 0,
                "preview": (room.last_text or "")[:160],
                "has_messages": room.last_text is not None,
                "last_message_id": room.last_message_id,
                "updated_at": room.updated_at,
                "working": working[room.id],
                "typing": [
                    str(u)
                    for u, p in joined.items()
                    if u in others and u != user and p.typing_until and p.typing_until > now()
                ],
            }
        )
    return sorted(result, key=lambda r: (not r["pinned"], not r["unread"]))


def one(room, user):
    return serialize_rooms(room.workspace_id, user, Room.objects.filter(pk=room.pk))[0]


def request_data(row, visible_projects):
    message = row.message
    return {
        "id": row.id,
        "kind": row.kind,
        "room_id": message.room_id,
        "author_id": message.author_id,
        "message_id": message.id,
        "recipient_id": row.recipient_id,
        "created_at": row.created_at,
        "text": message.text,
        "issue_id": row.issue_id
        if row.issue_id and row.issue.project_id in visible_projects and not row.issue.deleted_at
        else None,
    }


class IndexView(TeamView):
    def get(self, request, slug):
        from .feed import people, preferences, sidebar
        from .work import add_directory_work

        ws, user = self.workspace.id, request.user.id
        view = request.query_params.get("view")
        admin = self.membership.role == ROLE.ADMIN.value and not request.user.is_bot
        directory = people(ws, user, work_only=view == "work")
        if view != "core":
            add_directory_work(ws, directory, user)
        if view == "work":
            # Only return the work extension. The client checks user, role and
            # shared projects before joining it to the concurrently loaded index.
            fields = (
                "id", "projects", "automated", "permissions", "paused", "work", "waiting", "checks",
                "last_activity", "idle", "runs", "qa", "questions",
            )
            return Response({
                "me": user,
                "admin": admin,
                "people": [{key: person[key] for key in fields if key in person} for person in directory],
            })
        profile = Profile.objects.filter(workspace_id=ws, user_id=user).first() or Profile()
        allowed = project_ids(ws, user)
        rooms = visible_rooms(ws, user)
        queries = Request.objects.filter(
            message__room__in=rooms, message__deleted=False, resolved_at=None, recipient_id=user
        ).select_related("message", "issue").only(
            "id", "kind", "message__room_id", "message__author_id", "message__text",
            "recipient_id", "created_at", "issue__project_id", "issue__deleted_at",
        )
        visible = serialize_rooms(ws, user, rooms, profile)
        positions = {room["id"]: room.pop("read_position") for room in visible}
        notices = (
            Alert.objects.filter(
                workspace_id=ws,
                recipient_id=user,
                read_at=None,
                project_id__in=allowed,
                message=None,
                issue__workspace_id=ws,
                issue__deleted_at=None,
                issue__archived_at=None,
                issue__is_draft=False,
                issue__project_id=F("project_id"),
            )
            .exclude(issue__state__group="triage")
            .select_related("project", "issue")
            .only("id", "kind", "text", "created_at", "project__identifier", "issue__sequence_id")
            .order_by("-created_at")[:50]
        )
        return Response(
            {
                "me": user,
                "admin": admin,
                "projects": list(Project.objects.filter(pk__in=allowed).values("id", "name", "identifier")),
                "people": directory,
                "rooms": visible,
                "preferences": preferences(profile),
                "sidebar": sidebar(profile, directory, visible, user),
                "requests": [
                    {**request_data(row, allowed), "read": row.message_id <= positions.get(row.message.room_id, 0)}
                    for row in queries
                ],
                "alerts": [
                    {
                        "id": notice.id,
                        "project_id": notice.project_id,
                        "issue_id": notice.issue_id,
                        "kind": notice.kind,
                        "text": notice.text,
                        "created_at": notice.created_at,
                        "identifier": f"{notice.project.identifier}-{notice.issue.sequence_id}",
                    }
                    for notice in notices
                ],
            }
        )


class StreamView(TeamView):
    def get(self, request, slug):
        return Response({"channel": channel(self.workspace.id, request.user.id)})


class TypingView(TeamView):
    def get(self, request, slug, room_id):
        ws, user = self.workspace.id, request.user.id
        room = scope(ws, user, room_id)
        allowed = projects(ws).filter(project_id=room.project_id) if room.project_id else active(ws)
        typing = (
            Participant.objects.filter(
                room_id=room.id, typing_until__gt=now(), user_id__in=allowed.values("member_id")
            )
            .exclude(user_id=user)
            .values_list("user_id", flat=True)
        )
        return Response({"typing": list(typing)})


class RoomView(TeamView):
    @transaction.atomic
    def post(self, request, slug, room_id=None):
        ws, user, data = self.workspace.id, request.user.id, request.data
        if not room_id:
            return Response(one(create_room(ws, user, data), user))
        room = scope(ws, user, room_id, True)
        previous = audience(room) if {"name", "members", "pinned"} & data.keys() else set()
        # Mark-all advances the participant without taking the room lock.
        # Serialize the snapshot here so a concurrent typing update cannot undo a read.
        p, _ = Participant.objects.select_for_update().get_or_create(room=room, user_id=user)
        changed = False
        if "members" in data or "name" in data:
            admin = self.membership.role == ROLE.ADMIN.value and not request.user.is_bot
            if not _can_manage(room, user, admin):
                raise PermissionDenied("Only the group owner can edit this conversation.")
            if "name" in data:
                room.name = string(data, "name", 140, True)
                room.save(update_fields=["name"])
            if "members" in data:
                chosen = checked_members(ws, ids(data, "members") | {user}, user, room.project_id)
                if len(chosen) < 2:
                    invalid("Choose at least one teammate.")
                room.participants.exclude(user_id__in=chosen).delete()
                Participant.objects.bulk_create([Participant(room=room, user_id=u) for u in chosen - previous])
                Audit.objects.create(
                    workspace_id=ws,
                    actor_id=user,
                    target=room.id,
                    action="members",
                    detail={"members": sorted(map(str, chosen))},
                )
            changed = True
        for field in ("pinned", "muted"):
            if field in data:
                if type(data[field]) is not bool:
                    invalid("Choose on or off.")
                if field == "pinned" and room.kind != "direct" and data[field]:
                    from .feed import _sidebar_block

                    profile = Profile.objects.select_for_update().filter(workspace_id=ws, user_id=user).first()
                    stored = _sidebar_block(profile)
                    hidden = stored.get("hidden", [])
                    if profile and isinstance(hidden, list) and str(room.pk) in hidden:
                        visible = [key for key in hidden if key != str(room.pk)]
                        profile.preferences = {
                            **profile.preferences,
                            "sidebar": {**stored, "hidden": visible},
                        }
                        profile.save(update_fields=["preferences"])
                if field == "pinned" and room.kind == "direct" and not data[field]:
                    from .feed import pin_contact

                    profile = Profile.objects.select_for_update().filter(workspace_id=ws, user_id=user).first()
                    if profile:
                        for peer in previous - {user}:
                            pin_contact(profile, str(peer), False)
                setattr(p, field, data[field])
                changed = True
        if "read" in data:
            value = data["read"]
            if type(value) is not int or value < 0 or value > 2**63 - 1:
                invalid("Invalid read position.")
            if value > p.read:
                if not room.messages.filter(pk=value).exists():
                    invalid("Message unavailable.")
                p.read = value
                Alert.objects.filter(recipient_id=user, message__room=room, message_id__lte=value, read_at=None).update(
                    read_at=now()
                )
                changed = True
            transaction.on_commit(lambda: redis_instance().setex(f"team:online:{ws}:{user}", 90, "1"), robust=True)
        if data.get("typing") is True and (not p.typing_until or p.typing_until < now() + timedelta(seconds=3)):
            p.typing_until = now() + timedelta(seconds=6)
            from .tasks import expire_typing

            transaction.on_commit(lambda: expire_typing.apply_async(args=[str(room.id)], countdown=7), robust=True)
            changed = True
        if changed:
            p.save()
            if data.keys() == {"typing"}:
                refresh(ws, audience(room) - {user}, signal="team:typing")
            elif data.keys() == {"read"}:
                refresh(ws, [user], signal="team:read")
            else:
                refresh(ws, previous | audience(room) if {"name", "members", "typing"} & data.keys() else [user])
        if request.query_params.get("ack") == "1" and data.keys() == {"typing"}:
            return Response({"ok": True})
        return Response(one(room, user))


def mark_notifications_read(ws, user):
    """Mark the current user's visible rooms and alerts read. Keep rows; skip other recipients."""
    latest = Message.objects.filter(room=OuterRef("pk"), deleted=False).order_by("-id")
    rooms = visible_rooms(ws, user).annotate(last_message_id=Subquery(latest.values("id")[:1]))
    stamp = now()
    positions = {room.pk: room.last_message_id for room in rooms if room.last_message_id}
    # Reuse existing read cursors and never move a concurrent read backwards.
    Participant.objects.bulk_create(
        [Participant(room_id=pk, user_id=user) for pk in positions], ignore_conflicts=True, batch_size=250
    )
    rows = Participant.objects.select_for_update().filter(room_id__in=positions, user_id=user)
    advanced = []
    for row in rows:
        if positions[row.room_id] > row.read:
            row.read = positions[row.room_id]
            advanced.append(row)
    Participant.objects.bulk_update(advanced, ["read"], batch_size=250)
    from .native import KEY_PREFIX, mark_seen

    unread = Alert.objects.filter(workspace_id=ws, recipient_id=user, read_at=None, created_at__lte=stamp)
    bridged = list(unread.filter(key__startswith=KEY_PREFIX))
    unread.update(read_at=stamp)
    for alert in bridged:
        mark_seen(alert)
    refresh(ws, [user])


class AlertView(TeamView):
    def post(self, request, slug, alert_id):
        Alert.objects.filter(workspace=self.workspace, recipient=request.user, pk=alert_id, read_at=None).update(
            read_at=now()
        )
        from .native import mark_seen

        mark_seen(alert_id)
        refresh(self.workspace.id, [request.user.id])
        return Response({"ok": True})


class NotificationsReadView(TeamView):
    @transaction.atomic
    def post(self, request, slug):
        mark_notifications_read(self.workspace.id, request.user.id)
        return Response({"ok": True})


class AgentView(TeamView):
    @transaction.atomic
    def post(self, request, slug, user_id):
        from .feed import people

        if request.user.is_bot or self.membership.role != ROLE.ADMIN.value:
            raise PermissionDenied()
        agent = get_object_or_404(
            Agent.objects.select_for_update(), profile__workspace=self.workspace, profile__user_id=user_id
        )
        data = request.data
        if "paused" in data and type(data["paused"]) is bool:
            agent.paused = data["paused"]
        elif "permissions" in data:
            values = data["permissions"]
            if not isinstance(values, list) or not all(
                p in ("chat", "work", "review", "qa", "coordinate") for p in values
            ):
                invalid("Choose chat, coordinate, work, review or qa.")
            agent.permissions = sorted(set(values))
        else:
            invalid("Choose a permission or pause state.")
        agent.save()
        Audit.objects.create(
            workspace=self.workspace,
            actor=request.user,
            action="agent_settings",
            target=agent.pk,
            detail={"paused": agent.paused, "permissions": agent.permissions},
        )
        from .tasks import reconcile

        transaction.on_commit(lambda: reconcile.delay(), robust=True)
        refresh(self.workspace.id, active(self.workspace.id).values_list("member_id", flat=True))
        return Response(
            next((p for p in people(self.workspace.id, request.user.id) if str(p["id"]) == str(user_id)), {})
        )
