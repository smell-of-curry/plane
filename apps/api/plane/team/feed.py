# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Team directory, profile, preferences, devices, and project-scoped feed."""

import os
import re
from datetime import timedelta, timezone as dt_timezone
from uuid import UUID
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from django.db import IntegrityError, transaction
from django.db.models import F, Prefetch, Q
from django.utils import timezone
from rest_framework.exceptions import NotFound, PermissionDenied, ValidationError
from rest_framework.response import Response

from plane.db.models import FileAsset, Issue, IssueActivity, IssueAssignee, IssueRelation, ModuleIssue, Project
from plane.db.models.state import StateGroup
from plane.db.models.project import ROLE

from .access import STAGE_TITLES, TeamView, active, item, project_ids, projects, refresh, visible_rooms

from .models import Agent, Audit, Device, Message, Profile, Update

SIDEBAR_SECTIONS = ("navigation", "favorites", "projects", "groups", "people")
SIDEBAR_LIMIT = 500

CLOCK = re.compile(r"^([01]\d|2[0-3]):[0-5]\d$")
EXPO = re.compile(r"^(ExponentPushToken|ExpoPushToken)\[[^\[\]]+\]$")
ALLOWED_DEVICES = ("PC", "Mobile", "Xbox", "PlayStation", "Nintendo Switch")
PROFILE_FIELDS = {
    "role": 100,
    "team": 100,
    "skills": 2000,
    "focus": 2000,
    "availability": 120,
    "timezone": 64,
    "backup": 100,
}
MEANINGFUL = {
    "name",
    "description",
    "parent",
    "priority",
    "state",
    "target_date",
    "start_date",
    "labels",
    "assignees",
    "comment",
}
CLOSED = {StateGroup.COMPLETED.value, StateGroup.CANCELLED.value}
FEED_DAYS = 21
FEED_LIMIT = 100
GROUP_WINDOW = timedelta(minutes=15)


def iso(value):
    if not value:
        return None
    if timezone.is_naive(value):
        value = timezone.make_aware(value, dt_timezone.utc)
    return value.astimezone(dt_timezone.utc).isoformat().replace("+00:00", "Z")


def preferences(profile):
    raw = (profile.preferences if profile else None) or {}
    return {
        "email": _flag(raw.get("email"), True),
        "push": _flag(raw.get("push"), True),
        "digest": _flag(raw.get("digest"), False),
        "quiet_start": raw.get("quiet_start") or "",
        "quiet_end": raw.get("quiet_end") or "",
    }


def _sidebar_block(profile):
    block = (profile.preferences or {}).get("sidebar") if profile else None
    return block if isinstance(block, dict) else {}


def _valid_sections(value):
    return (
        isinstance(value, list)
        and len(value) == len(SIDEBAR_SECTIONS)
        and all(isinstance(key, str) and key in SIDEBAR_SECTIONS for key in value)
        and len(set(value)) == len(value)
    )


def sidebar(profile, directory, rooms, user):
    """Keep only the viewer's explicit ordering. Unsorted rows still follow recent activity."""
    stored = _sidebar_block(profile)
    sections = stored.get("sections")
    available = {str(row["id"]) for row in directory} - {str(user)}
    groups = {str(row["id"]) for row in rooms if row["kind"] != "direct"}

    def visible(key, allowed):
        values = stored.get(key)
        if not isinstance(values, list):
            return []
        return list(dict.fromkeys(v for v in values[:SIDEBAR_LIMIT] if isinstance(v, str) and v in allowed))

    return {
        "sections": sections if _valid_sections(sections) else list(SIDEBAR_SECTIONS),
        "people": visible("people", available),
        "groups": visible("groups", groups),
        "hidden": visible("hidden", groups),
        "pins": visible("pins", available),
    }


def _write_notification_preferences(profile, data):
    current = preferences(profile)
    for key in ("email", "push", "digest"):
        if key in data:
            value = data.get(key)
            if not isinstance(value, bool):
                raise ValidationError({"detail": f"Invalid {key}."})
            current[key] = value
    for key in ("quiet_start", "quiet_end"):
        if key in data:
            value = data.get(key) or ""
            if not isinstance(value, str) or (value and not CLOCK.match(value)):
                raise ValidationError({"detail": "Quiet hours must be HH:MM or empty."})
            current[key] = value
    return {**(profile.preferences or {}), **current}


def pin_contact(profile, peer, pinned):
    # A personal bookmark does not start a DM or add an empty conversation to someone else's sidebar.
    stored = _sidebar_block(profile)
    current = list(stored.get("pins", []))
    if pinned and peer not in current:
        if len(current) >= SIDEBAR_LIMIT:
            raise ValidationError({"detail": "Unpin another person first."})
        current.append(peer)
    elif not pinned and peer in current:
        current.remove(peer)
    else:
        return
    profile.preferences = {**(profile.preferences or {}), "sidebar": {**stored, "pins": current}}
    profile.save(update_fields=["preferences"])


def people(workspace_id, viewer_id, *, work_only=False):
    private = _private_ids()
    members = (
        active(workspace_id)
        .select_related("member")
        .prefetch_related(
            Prefetch(
                "member__avatar_asset",
                queryset=FileAsset.objects.select_related("workspace").only(
                    "id",
                    "entity_type",
                    "workspace_id",
                    "project_id",
                    "issue_id",
                    "workspace__id",
                    "workspace__slug",
                ),
            )
        )
        .only(
            "member_id",
            "member__id",
            "member__display_name",
            "member__first_name",
            "member__last_name",
            "member__is_bot",
            "member__avatar",
            "member__avatar_asset_id",
        )
    )
    if work_only:
        members = members.prefetch_related(None).only("member_id", "member__is_bot")
    members = list(members)
    member_ids = [row.member_id for row in members]
    if viewer_id not in member_ids:
        return []
    owned = {member_id: set() for member_id in member_ids}
    if member_ids:
        for member_id, project_id in (
            projects(workspace_id).filter(member_id__in=member_ids).values_list("member_id", "project_id")
        ):
            if project_id not in private:
                owned[member_id].add(project_id)
    viewer_projects = owned.get(viewer_id, set())
    profiles = {} if work_only else {
        profile.user_id: profile
        for profile in Profile.objects.filter(workspace_id=workspace_id, user_id__in=member_ids).only(
            "user_id",
            "role",
            "team",
            "skills",
            "focus",
            "availability",
            "timezone",
            "backup",
            "devices",
        )
    }
    agents = {}
    agent_ids = []
    for agent in (
        Agent.objects.filter(profile__workspace_id=workspace_id, profile__user_id__in=member_ids)
        .annotate(user_id=F("profile__user_id"))
        .only("id", "profile_id", "owner_id", "role", "paused", "permissions")
    ):
        agents[agent.user_id] = agent
        agent_ids.append(agent.id)
    configured = {agent_id: set() for agent_id in agent_ids}
    if agent_ids:
        # Match Agent.projects: Project's default manager hides soft-deleted rows.
        for agent_id, project_id in Agent.projects.through.objects.filter(
            agent_id__in=agent_ids, project__deleted_at__isnull=True
        ).values_list("agent_id", "project_id"):
            configured[agent_id].add(project_id)
    rows = []
    for membership in members:
        user = membership.member
        agent = agents.get(user.id)
        if user.is_bot and agent is None:
            continue
        shared = _shared_projects(
            owned.get(user.id, set()),
            configured.get(agent.id) if agent is not None else None,
            viewer_projects,
        )
        if agent is not None and not shared:
            continue
        if work_only:
            rows.append({
                "id": str(user.id),
                "projects": shared,
                "automated": agent is not None,
                "paused": bool(agent and agent.paused),
                "permissions": _agent_permissions(agent),
            })
        else:
            rows.append(_person(user, profiles.get(user.id), agent, shared))
    if work_only:
        return rows
    rows.sort(key=lambda row: (row["name"].lower(), row["id"]))
    return rows


def _shared_projects(owned, configured, viewer_projects):
    projects_owned = set(owned)
    if configured:
        projects_owned &= configured
    return sorted(str(pid) for pid in projects_owned & viewer_projects)


def _agent_permissions(agent):
    raw = agent.permissions if agent and isinstance(agent.permissions, list) else []
    return ",".join(str(item) for item in raw if item)


def _person(user, profile, agent, projects):
    name = (user.display_name or user.full_name or "").strip() or "Member"
    avatar = user.avatar_url or None
    permissions = ""
    owner = ""
    paused = False
    automated = False
    if agent is not None:
        automated = True
        owner = str(agent.owner_id) if agent.owner_id else ""
        paused = bool(agent.paused)
        permissions = _agent_permissions(agent)
    return {
        "id": str(user.id),
        "name": name,
        "avatar": avatar,
        "role": (profile.role if profile else "") or "",
        "team": (profile.team if profile else "") or "",
        "skills": (profile.skills if profile else "") or "",
        "focus": (profile.focus if profile else "") or "",
        "availability": (profile.availability if profile else "") or "",
        "timezone": (profile.timezone if profile and profile.timezone else "UTC") or "UTC",
        "backup": (profile.backup if profile else "") or "",
        "devices": _devices(profile),
        "automated": automated,
        "agent_role": agent.role if automated else "",
        "owner": owner,
        "permissions": permissions,
        "paused": paused,
        "projects": projects,
    }


def _devices(profile):
    raw = (profile.devices if profile else None) or []
    if not isinstance(raw, list):
        return []
    cleaned = []
    for value in raw:
        if value in ALLOWED_DEVICES and value not in cleaned:
            cleaned.append(value)
    return cleaned


def _devices_payload(value):
    if not isinstance(value, list):
        raise ValidationError({"detail": "Invalid devices."})
    cleaned = []
    for entry in value:
        if entry not in ALLOWED_DEVICES:
            raise ValidationError({"detail": "Invalid devices."})
        if entry in cleaned:
            raise ValidationError({"detail": "Duplicate devices."})
        cleaned.append(entry)
    return cleaned


def _backup_id(workspace, viewer, value):
    if not value:
        return ""
    backup_id = str(_uuid(value))
    if backup_id == str(viewer.id):
        raise ValidationError({"detail": "Backup must be a teammate."})
    allowed = {row["id"] for row in people(workspace.id, viewer.id) if row["projects"] and not row["automated"]}
    if backup_id not in allowed:
        raise ValidationError({"detail": "Backup must be a teammate."})
    return backup_id


def _flag(value, default):
    if value is None or value == "":
        return default
    if isinstance(value, str):
        return value.strip().lower() not in ("0", "false", "off", "no")
    return bool(value)


def _profile(workspace, user):
    profile, _ = Profile.objects.get_or_create(workspace=workspace, user=user)
    return profile


def _uuid(value):
    try:
        return UUID(str(value))
    except (TypeError, ValueError, AttributeError):
        raise ValidationError({"detail": "Invalid identifier."})


def _private_ids():
    ids = set()
    for part in (os.environ.get("TEAM_PRIVATE_PROJECTS") or "").split(","):
        part = part.strip()
        if not part:
            continue
        try:
            ids.add(UUID(part))
        except ValueError:
            continue
    return ids


def _feed_projects(workspace_id, user_id):
    private = _private_ids()
    return [pid for pid in project_ids(workspace_id, user_id) if pid not in private]


def _live_issue(issue, project_id=None):
    if issue is None or issue.deleted_at or issue.archived_at or issue.is_draft:
        return False
    if project_id and issue.project_id != project_id:
        return False
    if issue.state_id and issue.state and issue.state.group == StateGroup.TRIAGE.value:
        return False
    return True


def _post(pid, author_id, project_id, text, created_at, kind, issue=None, room_id=None, message_id=None):
    return {
        "id": str(pid),
        "author_id": str(author_id) if author_id else "",
        "project_id": str(project_id) if project_id else "",
        "text": text or "",
        "created_at": iso(created_at),
        "kind": kind,
        "item": item(issue, module_name="") if issue is not None else None,
        "room_id": str(room_id) if room_id else None,
        "message_id": message_id,
        "_sort": created_at or timezone.now(),
    }


def _issue_qs(project_ids_):
    return Issue.issue_objects.select_related("project", "state").filter(project_id__in=project_ids_)


def _collect_updates(project_ids_):
    posts = []
    rows = (
        Update.objects.filter(project_id__in=project_ids_)
        .select_related("item", "item__project", "item__state", "project")
        .order_by("-created_at")[:FEED_LIMIT]
    )
    for row in rows:
        issue = row.item
        if issue is not None and not _live_issue(issue, row.project_id):
            continue
        posts.append(
            _post(
                f"update:{row.id}", row.author_id, row.project_id, row.text, row.created_at, row.kind or "update", issue
            )
        )
    return posts


def _collect_messages(workspace_id, user_id, project_ids_, author_id=None):
    rooms = visible_rooms(workspace_id, user_id).filter(kind__in=["project", "issue"], project_id__in=project_ids_)
    since = timezone.now() - timedelta(days=FEED_DAYS)
    source = Message.objects.filter(room__in=rooms, deleted=False, created_at__gte=since)
    if author_id:
        source = source.filter(author_id=author_id)
    messages = list(
        source.select_related(
            "room", "item", "item__project", "item__state", "room__issue__project", "room__issue__state"
        ).order_by("-created_at", "-id")[:400]
    )
    # A conversation is one entry even when the speaker changes. Only quote
    # the latest speaker’s consecutive lines. Keep work items and threads distinct.
    latest = {}
    speaker_changed = set()
    posts = []
    for message in messages:
        issue = message.item or message.room.issue
        if issue is not None and not _live_issue(issue, message.room.project_id):
            continue
        key = (message.room_id, issue.pk if issue else None, message.parent_id)
        last = latest.get(key)
        if last is not None and last["_sort"] - message.created_at <= GROUP_WINDOW:
            last["message_count"] += 1
            if last["author_id"] != str(message.author_id):
                speaker_changed.add(key)
            elif key not in speaker_changed and last["message_count"] <= 3 and message.text:
                excerpt = message.text + "\n" + last["text"]
                if len(excerpt) <= 500:
                    last["text"] = excerpt
            continue
        if len(posts) >= 12:
            continue
        post = _post(
            f"message:{message.id}",
            message.author_id,
            message.room.project_id,
            message.text[:500] or "Shared a file",
            message.created_at,
            "message",
            issue,
            message.room_id,
            message.id,
        )
        post["message_count"] = 1
        posts.append(post)
        latest[key] = post
        speaker_changed.discard(key)
    return posts


def _collect_activity(project_ids_):
    since = timezone.now() - timedelta(days=FEED_DAYS)
    rows = list(
        IssueActivity.objects.filter(
            project_id__in=project_ids_,
            created_at__gte=since,
            issue__deleted_at__isnull=True,
            issue__project_id=F("project_id"),
            issue__archived_at__isnull=True,
            issue__is_draft=False,
        )
        .exclude(issue__state__group=StateGroup.TRIAGE.value)
        .filter(Q(verb="created") | Q(field__in=MEANINGFUL) | Q(issue_comment_id__isnull=False))
        .select_related("issue", "issue__project", "issue__state")
        .only(
            "created_at", "actor_id", "project_id", "field", "verb", "comment", "new_value", "issue_comment_id",
            "issue__name", "issue__sequence_id", "issue__deleted_at", "issue__archived_at", "issue__is_draft",
            "issue__project__identifier", "issue__state__group", "issue__state__name",
        )
        .order_by("-created_at", "-id")[:400]
    )
    rows.sort(key=lambda row: (row.created_at, str(row.id)))
    groups = []
    for row in rows:
        issue = row.issue
        if not _live_issue(issue, row.project_id):
            continue
        if (
            groups
            and groups[-1]["issue_id"] == issue.id
            and groups[-1]["author_id"] == row.actor_id
            and row.created_at - groups[-1]["created_at"] <= GROUP_WINDOW
        ):
            groups[-1]["texts"].append(_activity_text(row, issue))
            groups[-1]["created_at"] = row.created_at
            groups[-1]["id"] = row.id
            continue
        groups.append(
            {
                "id": row.id,
                "issue_id": issue.id,
                "author_id": row.actor_id,
                "project_id": row.project_id,
                "texts": [_activity_text(row, issue)],
                "created_at": row.created_at,
                "issue": issue,
            }
        )
    return [
        _post(
            f"activity:{group['id']}",
            group["author_id"],
            group["project_id"],
            "\n".join(dict.fromkeys(group["texts"])),
            group["created_at"],
            "activity",
            group["issue"],
        )
        for group in groups[-FEED_LIMIT:]
    ]


def _activity_text(activity, issue):
    ident = f"{issue.project.identifier}-{issue.sequence_id}"
    comment = (activity.comment or "").strip()
    if activity.field in ("description", "comment") or activity.issue_comment_id:
        return f"{ident} {comment}".strip()
    extra = (activity.new_value or "").strip()
    if comment and extra:
        return f"{ident} {comment} {extra}".strip()
    if comment:
        return f"{ident} {comment}".strip()
    if activity.verb == "created":
        return f"{ident} created"
    return f"{ident} updated"


def _collect_blockers(project_ids_):
    posts = []
    relations = (
        IssueRelation.objects.filter(
            project_id__in=project_ids_,
            relation_type="blocked_by",
            issue__deleted_at__isnull=True,
            related_issue__deleted_at__isnull=True,
            issue__project_id=F("project_id"),
            related_issue__project_id__in=project_ids_,
        )
        .exclude(issue__state__group__in=CLOSED)
        .exclude(related_issue__state__group__in=CLOSED)
        .exclude(issue__archived_at__isnull=False)
        .exclude(related_issue__archived_at__isnull=False)
        .select_related(
            "issue", "issue__project", "issue__state", "related_issue", "related_issue__project", "related_issue__state"
        )
        .order_by("-created_at")[:40]
    )
    for relation in relations:
        if not _live_issue(relation.issue, relation.project_id) or not _live_issue(relation.related_issue):
            continue
        blocked = item(relation.issue, module_name="")
        blocker = item(relation.related_issue, module_name="")
        posts.append(
            _post(
                f"blocker:{relation.id}",
                relation.issue.created_by_id,
                relation.project_id,
                f"{blocked['identifier']} is blocked by {blocker['identifier']}",
                relation.created_at,
                "blocker",
                relation.issue,
            )
        )
    return posts


def _collect_reviews(workspace_id, project_ids_):
    try:
        from plane.teamqa.models import Build
    except Exception:
        return []
    posts = []
    builds = (
        Build.objects.filter(
            review__workspace_id=workspace_id,
            review__project_id__in=project_ids_,
            review__paused=False,
            superseded_at__isnull=True,
            prepared_at__isnull=False,
            approved_at__isnull=True,
            review__issue__deleted_at__isnull=True,
            review__issue__project_id=F("review__project_id"),
        )
        .select_related("review", "review__issue", "review__issue__project", "review__issue__state")
        .order_by("-prepared_at")[:40]
    )
    for build in builds:
        issue = build.review.issue
        if not _live_issue(issue, build.review.project_id):
            continue
        packed = item(issue, module_name="")
        posts.append(
            _post(
                f"review:{issue.id}",
                issue.created_by_id,
                issue.project_id,
                f"{packed['identifier']} is ready for review",
                build.prepared_at or build.verified_at,
                "review",
                issue,
            )
        )
    return posts


def feed_posts(workspace_id, user_id, author_id=None):
    project_ids_ = _feed_projects(workspace_id, user_id)
    if not project_ids_:
        return []
    posts = []
    posts.extend(_collect_updates(project_ids_))
    posts.extend(_collect_messages(workspace_id, user_id, project_ids_, author_id))
    posts.extend(_collect_activity(project_ids_))
    posts.extend(_collect_blockers(project_ids_))
    posts.extend(_collect_reviews(workspace_id, project_ids_))
    if author_id:
        posts = [post for post in posts if post["author_id"] == str(author_id)]
    posts.sort(key=lambda post: post["_sort"], reverse=True)
    # Resolve stage names once, only for visible rows that survived sorting.
    page = posts[:FEED_LIMIT]
    stages = [p["item"] for p in page if p["item"] and p["item"]["name"] in STAGE_TITLES]
    if stages:
        names = {}
        for issue_id, title in ModuleIssue.objects.filter(
            issue_id__in={row["id"] for row in stages},
            project_id=F("issue__project_id"),
            module__project_id=F("issue__project_id"),
            module__workspace_id=workspace_id,
            module__deleted_at=None,
            module__archived_at=None,
        ).order_by("-created_at", "-id").values_list("issue_id", "module__name"):
            names.setdefault(str(issue_id), title)
        for row in stages:
            if name := names.get(row["id"]):
                row["name"] = f"{name} · {row['name']}"
    trimmed = []
    for post in page:
        post.pop("_sort", None)
        trimmed.append(post)
    return trimmed


def _work(workspace_id, viewer_id, user_id):
    shared = set(_feed_projects(workspace_id, viewer_id)) & set(_feed_projects(workspace_id, user_id))
    if not shared:
        return []
    issue_ids = IssueAssignee.objects.filter(
        assignee_id=user_id, project_id__in=shared, deleted_at__isnull=True
    ).values_list("issue_id", flat=True)
    issues = _issue_qs(shared).filter(id__in=issue_ids).exclude(state__group__in=CLOSED).order_by("-updated_at")[:50]
    return [item(issue) for issue in issues]


def _audience(workspace_id, project_id):
    from .access import projects

    return list(projects(workspace_id).filter(project_id=project_id).values_list("member_id", flat=True))


class FeedView(TeamView):
    def get(self, request, slug):
        profile = Profile.objects.filter(workspace=self.workspace, user=request.user).first()
        return Response(
            {
                "posts": feed_posts(self.workspace.id, request.user.id),
                "last_visit": iso(profile.visited) if profile else None,
            }
        )

    def post(self, request, slug, **kwargs):
        if request.data.get("seen") is True:
            profile = _profile(self.workspace, request.user)
            profile.visited = timezone.now()
            profile.save(update_fields=["visited"])
            return self.get(request, slug)
        text = request.data.get("text")
        project_id = request.data.get("project_id")
        if not isinstance(text, str) or not text.strip():
            raise ValidationError({"detail": "Text is required."})
        text = text.strip()
        if len(text) > 4000:
            raise ValidationError({"detail": "Text is too long."})
        project_id = _uuid(project_id)
        allowed = set(_feed_projects(self.workspace.id, request.user.id))
        if project_id not in allowed:
            raise PermissionDenied("Project membership required.")
        project = Project.objects.filter(pk=project_id, workspace=self.workspace).first()
        if project is None:
            raise NotFound("Project unavailable.")
        update = Update.objects.create(project=project, author=request.user, text=text, kind="update")
        refresh(self.workspace.id, _audience(self.workspace.id, project.id))
        packed = _post(
            f"update:{update.id}", update.author_id, update.project_id, update.text, update.created_at, "update"
        )
        packed.pop("_sort", None)
        return Response(packed)


class ProfileView(TeamView):
    def get(self, request, slug, user_id=None):
        user_id = _uuid(user_id)
        roster = {row["id"]: row for row in people(self.workspace.id, request.user.id)}
        person = roster.get(str(user_id))
        if person is None:
            raise NotFound("Profile unavailable.")
        return Response(
            {
                "person": person,
                "work": _work(self.workspace.id, request.user.id, user_id),
                "activity": feed_posts(self.workspace.id, request.user.id, author_id=user_id)[:40],
            }
        )

    @transaction.atomic
    def post(self, request, slug, **kwargs):
        guest = self.membership.role == ROLE.GUEST.value
        if guest and set(request.data) - ((set(PROFILE_FIELDS) - {"backup"}) | {"devices"}):
            raise ValidationError({"detail": "Only personal team profile fields may be updated."})
        target_id = kwargs.get("user_id")
        target = request.user
        if target_id is not None and str(target_id) != str(request.user.id):
            if request.user.is_bot or self.membership.role != ROLE.ADMIN.value:
                raise PermissionDenied("Workspace admin access required.")
            membership = (
                active(self.workspace.pk)
                .select_related("member")
                .filter(member_id=_uuid(target_id), member__is_bot=False)
                .first()
            )
            if membership is None:
                raise NotFound("Profile unavailable.")
            target = membership.member
        profile, _ = Profile.objects.select_for_update().get_or_create(workspace=self.workspace, user=target)
        updates = []
        for field, limit in PROFILE_FIELDS.items():
            if field not in request.data:
                continue
            value = request.data.get(field)
            if value is None:
                value = ""
            if not isinstance(value, str):
                raise ValidationError({"detail": f"Invalid {field}."})
            value = value.strip()
            if len(value) > limit:
                raise ValidationError({"detail": f"{field} is too long."})
            if field == "timezone":
                value = value or "UTC"
                try:
                    ZoneInfo(value)
                except (ValueError, ZoneInfoNotFoundError):
                    raise ValidationError({"detail": "Invalid timezone."})
            if field == "backup":
                value = _backup_id(self.workspace, target, value)
            setattr(profile, field, value)
            updates.append(field)
        if "devices" in request.data:
            profile.devices = _devices_payload(request.data.get("devices"))
            updates.append("devices")
        if updates:
            profile.save(update_fields=updates)
            if target.pk != request.user.pk:
                Audit.objects.create(
                    workspace=self.workspace,
                    actor=request.user,
                    action="team_profile",
                    target=str(target.pk),
                    detail={"fields": sorted(updates)},
                )
            refresh(self.workspace.id, [target.pk, request.user.pk])
        if guest:
            return Response(_own_profile(target, profile))
        roster = {row["id"]: row for row in people(self.workspace.id, request.user.id)}
        person = roster.get(str(target.id))
        if person is None:
            raise NotFound("Profile unavailable.")
        return Response(person)


def _own_profile(user, profile):
    # A former member may have a saved backup contact. Do not expose it to a guest.
    return {**_person(user, profile, None, []), "backup": ""}


class OwnProfileView(ProfileView):
    """Only the route without a target ID permits guest access. Never load the team directory here."""

    minimum_workspace_role = ROLE.GUEST.value

    def get(self, request, slug):
        profile = Profile.objects.filter(workspace=self.workspace, user=request.user).first()
        return Response(_own_profile(request.user, profile))


class PreferencesView(TeamView):
    @transaction.atomic
    def post(self, request, slug, **kwargs):
        profile, _ = Profile.objects.select_for_update().get_or_create(workspace=self.workspace, user=request.user)
        profile.preferences = _write_notification_preferences(profile, request.data)
        profile.save(update_fields=["preferences"])
        refresh(self.workspace.id, [request.user.id])
        return Response(preferences(profile))


class SidebarView(TeamView):
    @transaction.atomic
    def post(self, request, slug, **kwargs):
        data = request.data
        if not isinstance(data, dict) or not data or set(data) - {"sections", "people", "groups", "pin", "hide"}:
            raise ValidationError({"detail": "Invalid sidebar settings."})
        ws, user = self.workspace.id, request.user.id
        profile, _ = Profile.objects.select_for_update().get_or_create(workspace=self.workspace, user=request.user)
        directory = people(ws, user)
        rooms = list(visible_rooms(ws, user).exclude(kind="direct").values("id", "kind"))
        allowed = {
            "people": {person["id"] for person in directory} - {str(user)},
            "groups": {str(room["id"]) for room in rooms},
        }
        current = sidebar(profile, directory, rooms, user)
        if "sections" in data:
            if not _valid_sections(data["sections"]):
                raise ValidationError({"detail": "Invalid sections."})
            current["sections"] = data["sections"]
        for key, available in allowed.items():
            if key not in data:
                continue
            values = data[key]
            if (
                not isinstance(values, list)
                or len(values) > SIDEBAR_LIMIT
                or not all(isinstance(item, str) and item in available for item in values)
                or len(values) != len(set(values))
            ):
                raise ValidationError({"detail": f"Invalid {key}."})
            current[key] = values
        if "hide" in data:
            change = data["hide"]
            if (
                not isinstance(change, dict)
                or not isinstance(change.get("room"), str)
                or change["room"] not in allowed["groups"]
                or not isinstance(change.get("hidden"), bool)
            ):
                raise ValidationError({"detail": "Choose a group from this workspace."})
            room = change["room"]
            hidden = current["hidden"]
            if change["hidden"] and room not in hidden:
                if len(hidden) >= SIDEBAR_LIMIT:
                    raise ValidationError({"detail": "Restore a group before hiding another."})
                hidden.append(room)
            elif not change["hidden"] and room in hidden:
                hidden.remove(room)
        profile.preferences = {**(profile.preferences or {}), "sidebar": current}
        profile.save(update_fields=["preferences"])
        if "pin" in data:
            pin = data["pin"]
            if (
                not isinstance(pin, dict)
                or not isinstance(pin.get("person"), str)
                or pin["person"] not in allowed["people"]
                or not isinstance(pin.get("pinned"), bool)
            ):
                raise ValidationError({"detail": "Choose a teammate to pin."})
            pin_contact(profile, pin["person"], pin["pinned"])
        refresh(ws, [user])
        return Response(sidebar(profile, directory, rooms, user))


class DeviceView(TeamView):
    def post(self, request, slug, **kwargs):
        token = request.data.get("token")
        if not isinstance(token, str) or not token.strip():
            raise ValidationError({"detail": "Token is required."})
        token = token.strip()
        if len(token) > 256 or not EXPO.match(token):
            raise ValidationError({"detail": "Invalid Expo token."})
        remove = request.data.get("remove") is True
        # A foreground check or native token callback may repeat a registration.
        # Skip the row lock and avoid notifying every open session for a no-op.
        owned = Device.objects.filter(token=token, profile__workspace=self.workspace, profile__user=request.user)
        already_registered = owned.exists()
        if (remove and not already_registered) or (not remove and already_registered):
            return Response({"ok": True})
        profile = _profile(self.workspace, request.user)
        with transaction.atomic():
            existing = Device.objects.select_for_update().filter(token=token).first()
            if remove:
                if not existing or existing.profile_id != profile.id:
                    return Response({"ok": True})
                existing.delete()
            elif existing is None:
                try:
                    with transaction.atomic():
                        Device.objects.create(profile=profile, token=token)
                except IntegrityError:
                    if not Device.objects.filter(token=token).exclude(profile=profile).update(profile=profile):
                        return Response({"ok": True})
            elif existing.profile_id != profile.id:
                existing.profile = profile
                existing.save(update_fields=["profile"])
            else:
                return Response({"ok": True})
        refresh(self.workspace.id, [request.user.id])
        return Response({"ok": True})
