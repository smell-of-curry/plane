# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Idempotent workspace team provisioning. Dry-run unless --apply is passed."""

import json
import os
from pathlib import Path
from uuid import UUID, uuid4

from django.core.management.base import BaseCommand, CommandError
from django.db import transaction
from django.db.models import Q

from plane.db.models import (
    Profile as UserProfile,
    Project,
    ProjectMember,
    ProjectNetwork,
    ProjectUserProperty,
    User,
    Workspace,
    WorkspaceMember,
    WorkspaceUserProperties,
)
from plane.db.models.project import ROLE
from plane.team.models import Agent, Audit, Participant, Profile, Room

AGENT_ROLES = ("engineer", "reviewer", "asset", "manager", "qa")
PERMISSIONS = ("chat", "work", "review", "qa", "coordinate")
PROFILE_LIMITS = {"role": 100, "team": 100, "skills": 2000, "focus": 2000, "title": 100}
AVATAR_LIMIT = 800


def _fail(detail):
    raise CommandError(detail)


def _uuid(value, label):
    try:
        return UUID(str(value))
    except (TypeError, ValueError, AttributeError):
        _fail(f"Invalid {label}.")


def _text(value, label, limit, required=False):
    if value is None:
        value = ""
    if not isinstance(value, str) or "\0" in value or len(value) > limit:
        _fail(f"Invalid {label}.")
    value = value.strip()
    if required and not value:
        _fail(f"Provide {label}.")
    return value


def _bool(value, label, default):
    if value is None:
        return default
    if type(value) is not bool:
        _fail(f"Invalid {label}.")
    return value


def _int(value, label, default, maximum):
    if value is None:
        return default
    if type(value) is not int or value < 1 or value > maximum:
        _fail(f"Invalid {label}.")
    return value


def _list(payload, key):
    value = payload.get(key, [])
    if value is None:
        return []
    if not isinstance(value, list):
        _fail(f"Invalid {key}.")
    return value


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


def _load_config(path):
    raw = (path or "").strip()
    if not raw or "://" in raw or raw.startswith("http:") or raw.startswith("https:"):
        _fail("Provide a local config file.")
    target = Path(raw)
    if not target.is_file():
        _fail("Config file is unavailable.")
    try:
        payload = json.loads(target.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError):
        _fail("Config file is not valid JSON.")
    if not isinstance(payload, dict):
        _fail("Config must be an object.")
    return payload


def _avatar(value):
    if value in (None, ""):
        return ""
    path = _text(value, "avatar", AVATAR_LIMIT, required=True)
    if any(ch.isspace() for ch in path):
        _fail("Invalid avatar.")
    return path


def _permissions(value):
    if value is None:
        return ["chat"]
    if not isinstance(value, list) or not value:
        _fail("Invalid permissions.")
    cleaned = []
    for item in value:
        if item not in PERMISSIONS:
            _fail("Choose chat, coordinate, work, review or qa.")
        if item not in cleaned:
            cleaned.append(item)
    return cleaned


def _project_ids(workspace, values, private):
    if not isinstance(values, list) or not values:
        _fail("Choose at least one project.")
    ids = []
    for item in values:
        project_id = _uuid(item, "project")
        if project_id in ids:
            _fail("Duplicate project mapping.")
        ids.append(project_id)
    projects = {
        row.id: row for row in Project.objects.filter(workspace=workspace, pk__in=ids, archived_at__isnull=True)
    }
    if set(projects) != set(ids):
        _fail("Project is unavailable in this workspace.")
    for project in projects.values():
        if project.id in private or project.network == ProjectNetwork.SECRET.value:
            _fail("Private project exclusions cannot be assigned.")
    return ids, projects


class Command(BaseCommand):
    help = "Configure team agents, people profiles, and groups. Dry-run unless --apply."

    def add_arguments(self, parser):
        parser.add_argument("--slug", required=True, help="Workspace slug")
        parser.add_argument("--config", required=True, help="Local private JSON config file")
        parser.add_argument("--apply", action="store_true", help="Write changes. Default is dry-run.")

    def handle(self, *args, **options):
        plan = self._plan(options["slug"], options["config"])
        if not options["apply"]:
            self.stdout.write(self._summary(plan, applied=False))
            return
        with transaction.atomic():
            self._apply(plan)
        self.stdout.write(self._summary(plan, applied=True))

    def _plan(self, slug, config_path):
        slug = (slug or "").strip()
        if not slug:
            _fail("Workspace slug is required.")
        workspace = Workspace.objects.filter(slug=slug).first()
        if workspace is None:
            _fail("Workspace is unavailable.")
        payload = _load_config(config_path)
        owner_id = _uuid(payload.get("owner"), "owner")
        owner = User.objects.filter(pk=owner_id).first()
        owner_member = WorkspaceMember.objects.filter(workspace=workspace, member_id=owner_id).first()
        if (
            owner is None
            or not owner.is_active
            or owner.is_bot
            or owner_member is None
            or not owner_member.is_active
            or owner_member.role != ROLE.ADMIN.value
        ):
            _fail("Owner must be an enabled workspace admin.")
        private = _private_ids()
        member_ids = set(
            WorkspaceMember.objects.filter(workspace=workspace, is_active=True).values_list("member_id", flat=True)
        )
        personal = {str(owner_id), *(str(uid) for uid in member_ids)}
        for item in _list(payload, "agents") + _list(payload, "people"):
            if isinstance(item, dict) and item.get("user_id") not in (None, ""):
                personal.add(str(_uuid(item.get("user_id"), "user_id")))
        agents = self._plan_agents(workspace, payload, owner, private, personal)
        people = self._plan_people(workspace, payload, agents)
        groups = self._plan_groups(workspace, payload, agents, private)
        return {
            "workspace": workspace,
            "owner": owner,
            "agents": agents,
            "people": people,
            "groups": groups,
        }

    def _plan_agents(self, workspace, payload, owner, private, personal):
        rows = []
        emails, user_ids, mappings, roles = set(), set(), set(), {}
        for item in _list(payload, "agents"):
            if not isinstance(item, dict):
                _fail("Invalid agent.")
            email = _text(item.get("email"), "email", 255, required=True).lower()
            if "@" not in email or email in emails:
                _fail("Duplicate or invalid agent email.")
            emails.add(email)
            role = _text(item.get("role"), "role", 32, required=True)
            if role not in AGENT_ROLES:
                _fail("Choose engineer, reviewer, asset, manager or qa.")
            space = _text(item.get("space"), "space", 128, required=True)
            bot = _text(item.get("bot"), "bot", 128, required=True)
            if space in personal or space.lower().startswith("personal"):
                _fail("Personal spaces cannot be used.")
            mapping = (space, bot)
            if mapping in mappings:
                _fail("Duplicate bot mapping.")
            mappings.add(mapping)
            user_id = item.get("user_id")
            user = None
            if user_id not in (None, ""):
                user_id = _uuid(user_id, "user_id")
                if user_id in user_ids or user_id == owner.id:
                    _fail("Duplicate or invalid agent user.")
                user_ids.add(user_id)
                user = User.objects.filter(pk=user_id).first()
                if user is None or not user.is_active:
                    _fail("Existing agent user is unavailable.")
                if not user.is_bot:
                    _fail("Existing human accounts cannot become agents.")
                if (user.email or "").lower() != email:
                    _fail("Bot identity collision.")
            else:
                user_id = None
                existing = User.objects.filter(email=email).first()
                if existing is not None:
                    if not existing.is_bot or not existing.is_active:
                        _fail("Bot identity collision.")
                    user = existing
                    if user.id in user_ids or user.id == owner.id:
                        _fail("Duplicate or invalid agent user.")
                    user_ids.add(user.id)
            taken = Agent.objects.filter(space=space, bot=bot).select_related("profile").first()
            if taken is not None and (user is None or taken.profile.user_id != user.id):
                _fail("Bot identity collision.")
            if user is not None:
                current = Agent.objects.filter(profile__workspace=workspace, profile__user=user).first()
                if current is not None and (current.space, current.bot) != mapping:
                    _fail("Bot identity collision.")
            project_ids, projects = _project_ids(workspace, item.get("projects"), private)
            row = {
                "user": user,
                "user_id": user.id if user is not None else user_id,
                "email": email,
                "name": _text(item.get("name"), "name", 255, required=True),
                "role": role,
                "title": _text(item.get("title"), "title", PROFILE_LIMITS["title"]),
                "skills": _text(item.get("skills"), "skills", PROFILE_LIMITS["skills"]),
                "focus": _text(item.get("focus"), "focus", PROFILE_LIMITS["focus"]),
                "team": _text(item.get("team"), "team", PROFILE_LIMITS["team"]),
                "space": space,
                "bot": bot,
                "project_ids": project_ids,
                "projects": projects,
                "avatar": _avatar(item.get("avatar")),
                "permissions": _permissions(item.get("permissions")),
                "paused": _bool(item.get("paused"), "paused", True),
                "daily_limit": _int(item.get("daily_limit"), "daily_limit", 30, 10000),
                "concurrency": _int(item.get("concurrency"), "concurrency", 2, 32),
                "created": user is None,
            }
            if role in roles:
                _fail("Duplicate agent role mapping.")
            roles[role] = row
            rows.append(row)
        return rows

    def _plan_people(self, workspace, payload, agents):
        agent_ids = {row["user"].id for row in agents if row["user"] is not None}
        rows = []
        seen = set()
        for item in _list(payload, "people"):
            if not isinstance(item, dict):
                _fail("Invalid person.")
            user_id = _uuid(item.get("user_id"), "user_id")
            if user_id in seen or user_id in agent_ids:
                _fail("Duplicate or invalid person.")
            seen.add(user_id)
            user = User.objects.filter(pk=user_id).first()
            member = WorkspaceMember.objects.filter(workspace=workspace, member_id=user_id).first()
            if (
                user is None
                or not user.is_active
                or user.is_bot
                or member is None
                or not member.is_active
                or member.role < ROLE.MEMBER.value
            ):
                _fail("People must already be active human workspace members.")
            rows.append(
                {
                    "user": user,
                    "role": _text(item.get("role"), "role", PROFILE_LIMITS["role"]),
                    "skills": _text(item.get("skills"), "skills", PROFILE_LIMITS["skills"]),
                    "team": _text(item.get("team"), "team", PROFILE_LIMITS["team"]),
                    "focus": _text(item.get("focus"), "focus", PROFILE_LIMITS["focus"]),
                }
            )
        return rows

    def _plan_groups(self, workspace, payload, agents, private):
        rows = []
        purposes = set()
        planned_roles = {row["role"]: row for row in agents}
        for item in _list(payload, "groups"):
            if not isinstance(item, dict):
                _fail("Invalid group.")
            name = _text(item.get("name"), "name", 140, required=True)
            purpose = _text(item.get("purpose"), "purpose", 32, required=True)
            if purpose in purposes or not purpose.replace("-", "").replace("_", "").isalnum():
                _fail("Duplicate or invalid group purpose.")
            purposes.add(purpose)
            project = None
            project_id = item.get("project_id")
            if project_id not in (None, ""):
                project_id = _uuid(project_id, "project_id")
                project = Project.objects.filter(workspace=workspace, pk=project_id, archived_at__isnull=True).first()
                if project is None:
                    _fail("Project is unavailable in this workspace.")
                if project.id in private or project.network == ProjectNetwork.SECRET.value:
                    _fail("Private project exclusions cannot be assigned.")
            members = item.get("members", [])
            if not isinstance(members, list):
                _fail("Invalid group members.")
            resolved = []
            for member in members:
                resolved.append(self._plan_member(workspace, member, project, planned_roles))
            identity = f"purpose:{project.id if project else '-'}:{purpose}"
            rows.append(
                {
                    "name": name,
                    "purpose": purpose,
                    "project": project,
                    "identity": identity,
                    "members": resolved,
                }
            )
        return rows

    def _plan_member(self, workspace, member, project, planned_roles):
        # A reviewed existing project identity can be matched independently of
        # mailbox verification. Never resolve an account by name or grant access.
        reviewed = ""
        if isinstance(member, dict):
            if not project or set(member) != {"user_id", "reviewed_display_name"}:
                _fail("Reviewed members require an existing project, ID and exact display name.")
            reviewed = _text(member["reviewed_display_name"], "reviewed name", 255, required=True)
            member = str(_uuid(member["user_id"], "member"))
        if not isinstance(member, str) or not member.strip():
            _fail("Invalid group member.")
        member = member.strip()
        if member.startswith("agent:"):
            role = member.split(":", 1)[1]
            if role not in AGENT_ROLES:
                _fail("Invalid group member.")
            planned = planned_roles.get(role)
            existing = list(
                Agent.objects.filter(profile__workspace=workspace, role=role).select_related("profile__user")[:2]
            )
            if planned is None and len(existing) != 1:
                _fail("Group agent mapping is unavailable.")
            if planned is not None and planned["user"] is None:
                return {"kind": "agent", "role": role, "user": None, "skip": False}
            user = planned["user"] if planned is not None else existing[0].profile.user
            return {"kind": "agent", "role": role, "user": user, "skip": False}
        user_id = _uuid(member, "member")
        user = User.objects.filter(pk=user_id).first()
        if reviewed and (not user or user.display_name != reviewed or user.is_bot):
            _fail("The reviewed project member no longer matches.")
        skip = not _verified_human(workspace, user, project, reviewed)
        return {"kind": "human", "role": "", "user": user, "reviewed": reviewed, "skip": skip}

    def _apply(self, plan):
        workspace, owner = plan["workspace"], plan["owner"]
        created_agents = {}
        for row in plan["agents"]:
            user = self._ensure_agent_user(row)
            row["user"] = user
            created_agents[row["role"]] = user
            self._ensure_agent_membership(workspace, user, row["project_ids"])
            profile, _ = Profile.objects.get_or_create(workspace=workspace, user=user)
            profile.role = row["title"]
            profile.skills = row["skills"]
            profile.focus = row["focus"]
            profile.team = row["team"]
            profile.save(update_fields=["role", "skills", "focus", "team"])
            agent, _ = Agent.objects.update_or_create(
                profile=profile,
                defaults={
                    "owner": owner,
                    "role": row["role"],
                    "space": row["space"],
                    "bot": row["bot"],
                    "paused": row["paused"],
                    "permissions": row["permissions"],
                    "concurrency": row["concurrency"],
                    "daily_limit": row["daily_limit"],
                },
            )
            agent.projects.set(row["project_ids"])
        for row in plan["people"]:
            profile, created = Profile.objects.get_or_create(workspace=workspace, user=row["user"])
            updates = []
            for field in ("role", "skills", "team", "focus"):
                incoming = row[field]
                current = getattr(profile, field) or ""
                if incoming and (created or not current):
                    setattr(profile, field, incoming)
                    updates.append(field)
            if updates:
                profile.save(update_fields=updates)
        for row in plan["groups"]:
            room, created = Room.objects.get_or_create(
                workspace=workspace,
                identity=row["identity"],
                defaults={
                    "project": row["project"],
                    "creator": owner,
                    "kind": "group",
                    "name": row["name"],
                    "purpose": row["purpose"],
                },
            )
            if not created:
                room.name = row["name"]
                room.purpose = row["purpose"]
                room.project = row["project"]
                room.kind = "group"
                room.save(update_fields=["name", "purpose", "project", "kind"])
            for member in row["members"]:
                user = member["user"]
                if member["kind"] == "agent" and user is None:
                    user = created_agents.get(member["role"])
                if user is None or member["skip"]:
                    continue
                if member["kind"] == "human":
                    user = User.objects.select_for_update().filter(pk=user.pk).first()
                    if not _verified_human(workspace, user, row["project"], member["reviewed"]):
                        continue
                if member["kind"] == "agent" and not _active_agent(workspace, user, row["project"]):
                    continue
                _, joined = Participant.objects.get_or_create(room=room, user=user)
                if joined and member.get("reviewed"):
                    Audit.objects.create(
                        workspace=workspace,
                        actor=owner,
                        target=room.id,
                        action="reviewed_member",
                        detail={"user_id": str(user.id), "project_id": str(row["project"].id)},
                    )
        Audit.objects.create(
            workspace=workspace,
            actor=owner,
            action="provision_team",
            target=str(workspace.id),
            detail={"agents": len(plan["agents"]), "people": len(plan["people"]), "groups": len(plan["groups"])},
        )

    def _ensure_agent_user(self, row):
        user = row["user"]
        if user is None:
            user = User.objects.create(
                username=f"team_{uuid4().hex[:16]}",
                email=row["email"],
                display_name=row["name"],
                first_name=row["name"][:255],
                is_bot=True,
                is_active=True,
                is_password_autoset=True,
                avatar=row["avatar"],
            )
            user.set_unusable_password()
            user.save(update_fields=["password"])
            UserProfile.objects.get_or_create(user=user)
            return user
        updates = []
        if user.display_name != row["name"]:
            user.display_name = row["name"]
            updates.append("display_name")
        if row["avatar"] and user.avatar != row["avatar"]:
            user.avatar = row["avatar"]
            updates.append("avatar")
        if not user.is_bot:
            _fail("Existing human accounts cannot become agents.")
        if user.has_usable_password():
            user.set_unusable_password()
            updates.append("password")
        if updates:
            user.save(update_fields=updates)
        UserProfile.objects.get_or_create(user=user)
        return user

    def _ensure_agent_membership(self, workspace, user, project_ids):
        member, created = WorkspaceMember.objects.get_or_create(
            workspace=workspace,
            member=user,
            defaults={"role": ROLE.MEMBER.value, "is_active": True},
        )
        if not created and (not member.is_active or member.role < ROLE.MEMBER.value):
            member.is_active = True
            member.role = ROLE.MEMBER.value
            member.save(update_fields=["is_active", "role", "updated_at"], disable_auto_set_user=True)
        WorkspaceUserProperties.objects.get_or_create(workspace=workspace, user=user)
        for project_id in project_ids:
            project_member = ProjectMember.objects.filter(project_id=project_id, member=user).first()
            if project_member is None:
                ProjectMember.objects.create(
                    project_id=project_id,
                    member=user,
                    workspace=workspace,
                    role=ROLE.MEMBER.value,
                    is_active=True,
                )
            elif not project_member.is_active or project_member.role < ROLE.MEMBER.value:
                project_member.is_active = True
                project_member.role = ROLE.MEMBER.value
                project_member.save(update_fields=["is_active", "role", "updated_at"], disable_auto_set_user=True)
            ProjectUserProperty.objects.get_or_create(user=user, project_id=project_id, workspace=workspace)

    def _summary(self, plan, applied):
        mode = "Applied" if applied else "Dry-run"
        created = sum(1 for row in plan["agents"] if row["created"])
        return (
            f"{mode}: {len(plan['agents'])} agents ({created} new), "
            f"{len(plan['people'])} people, {len(plan['groups'])} groups."
        )


def _verified_human(workspace, user, project, reviewed=""):
    if user is None or not user.is_active or user.is_bot:
        return False
    if reviewed and (not project or reviewed != user.display_name):
        return False
    if not reviewed and not user.is_email_verified:
        return False
    member = WorkspaceMember.objects.filter(
        workspace=workspace, member=user, is_active=True, role__gte=ROLE.MEMBER.value
    ).first()
    if member is None:
        return False
    if project is None:
        return True
    return (
        ProjectMember.objects.filter(
            project=project,
            member=user,
            is_active=True,
            role__gte=ROLE.MEMBER.value,
            project__archived_at__isnull=True,
        )
        .filter(Q(workspace=workspace) | Q(workspace_id=workspace.id))
        .exists()
    )


def _active_agent(workspace, user, project):
    if user is None or not user.is_active or not user.is_bot:
        return False
    if not WorkspaceMember.objects.filter(
        workspace=workspace, member=user, is_active=True, role__gte=ROLE.MEMBER.value
    ).exists():
        return False
    if project is None:
        return True
    return ProjectMember.objects.filter(
        project=project, member=user, is_active=True, role__gte=ROLE.MEMBER.value
    ).exists()
