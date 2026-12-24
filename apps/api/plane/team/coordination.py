# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Project-scoped manager and asset-coordinator reads. No adoption of legacy work."""

import json
import os
import re
from datetime import datetime, time, timedelta, timezone as dt_timezone
from uuid import UUID
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from django.db import transaction
from django.db.models import Q
from django.utils import timezone

from plane.app.permissions.base import ROLE
from plane.db.models import (
    FileAsset,
    Issue,
    IssueAssignee,
    IssueRelation,
    ModuleIssue,
    Project,
    User,
    WorkspaceMember,
)
from plane.db.models.module import ModuleStatus
from plane.db.models.state import StateGroup
from plane.teamqa.access import scoped_reviews
from plane.teamqa.models import Check, Review
from plane.teamqa.notices import working_minutes

from .access import active, projects, refresh
from .delivery import notify
from .models import Agent, Profile, Request, Update

CLOSED = {StateGroup.COMPLETED.value, StateGroup.CANCELLED.value}
OPEN_GAPS = {
    Check.Status.UNTESTED,
    Check.Status.CLAIMED,
    Check.Status.FAILED,
    Check.Status.BLOCKED,
    Check.Status.RETEST,
}
STOPPED = {"paused", "cancelled", "manual", "failed"}
STAGE_NAMES = {
    "Planning",
    "Investigation",
    "Modeling",
    "Assets",
    "Coding",
    "RES Integration",
    "Review",
}
ASSET_KEYS = {"assets", "modeling"}
PLAN_KEYS = {"planning", "investigation"}
STALL_AFTER = timedelta(days=3)
RECENT = timedelta(days=7)
DAY = 8 * 60
ASSET_KINDS = {"asset"}


def brief(project_id, actor_id):
    """JSON-safe project snapshot for a current member. Fail closed."""
    scope = _scope(project_id, actor_id)
    if not scope:
        return None
    return _brief(scope)


def assets(project_id, actor_id):
    """Asset needs grouped by owner. Same membership gate as brief."""
    payload = brief(project_id, actor_id)
    if payload is None:
        return None
    return {"project_id": payload["project_id"], "assets": payload["assets"]}


def census(project_id, actor_id):
    """Admin-only list of legacy cards that look like stages. Never writes."""
    scope = _scope(project_id, actor_id, admin=True)
    if not scope:
        return None
    project = scope["project"]
    adopted = set(_steps(project).values_list("issue_id", flat=True))
    rows = []
    for issue in _issues(project).filter(name__in=STAGE_NAMES).order_by("sequence_id"):
        if issue.id in adopted:
            continue
        modules = list(
            ModuleIssue.objects.filter(
                issue=issue,
                project_id=project.id,
                workspace_id=project.workspace_id,
                module__deleted_at__isnull=True,
            ).values_list("module_id", "module__name")[:3]
        )
        rows.append(
            {
                **_card(issue),
                "modules": [{"id": str(mid), "name": name} for mid, name in modules],
                "ambiguous": len(modules) != 1,
            }
        )
    titles = {}
    for row in rows:
        titles.setdefault(row["name"], 0)
        titles[row["name"]] += 1
    for row in rows:
        if titles[row["name"]] > 1:
            row["ambiguous"] = True
    return {"project_id": str(project.id), "legacy": rows, "adopted": False}


def sweep():
    """Beat entry. Coordinate-enabled projects only. Lead wires the schedule."""
    processed = 0
    for project_id in _enabled_projects():
        if _sweep_project(project_id):
            processed += 1
    return processed


def _named_projects(available, query):
    """Use text only to narrow an already authorized project list. Prefer the longest name at each position."""
    aliases = {}
    for project in available:
        for value in (project.name, project.identifier):
            label = " ".join(value.casefold().split())
            if label:
                aliases.setdefault(label, set()).add(project.id)
    if not aliases or not query:
        return available, False
    options = "|".join(map(re.escape, sorted(aliases, key=len, reverse=True)))
    matches = re.finditer(r"(?<!\w)(?:" + options + r")(?!\w)", " ".join(query.casefold().split()))
    selected = {pid for match in matches for pid in aliases[match[0]]}
    return ([project for project in available if project.id in selected], True) if selected else (available, False)


def shared_summary(workspace_id, agent_id, member_id, project_id=None, *, query="", assignments_only=False):
    """Direct reply context, limited to projects in common. No private conversation text."""
    from .work import shared_work

    try:
        workspace_id, agent_id, member_id = UUID(str(workspace_id)), UUID(str(agent_id)), UUID(str(member_id))
        project_id = UUID(str(project_id)) if project_id else None
    except (TypeError, ValueError, AttributeError):
        return None
    if not active(workspace_id).filter(member_id=agent_id).exists():
        return None
    if not active(workspace_id).filter(member_id=member_id).exists():
        return None
    agent = (
        Agent.objects.filter(profile__workspace_id=workspace_id, profile__user_id=agent_id, profile__user__is_bot=True)
        .prefetch_related("projects")
        .first()
    )
    member = User.objects.filter(pk=member_id, is_active=True, is_bot=False).first()
    if not agent or not member:
        return None
    overlap = _overlap(workspace_id, agent, member_id)
    if project_id:
        if project_id not in overlap:
            return None
        overlap = {project_id}
    elif not overlap:
        return None
    available = list(
        Project.objects.filter(
            pk__in=overlap, workspace_id=workspace_id, deleted_at__isnull=True, archived_at__isnull=True
        ).order_by("pk")
    )
    selected, named = _named_projects(available, query)
    current = shared_work(workspace_id, {agent_id: {project.id for project in selected}}).get(agent_id, [])
    scope = {
        "current_work": current,
        "projects": [str(project.id) for project in selected],
        "project_names": [project.name for project in selected],
        "project_codes": [project.identifier for project in selected],
        "explicit_project": named,
    }
    if assignments_only:
        return scope
    details, work, requests, updates = [], [], [], []
    for project in selected:
        pid = project.id
        opened = _issues(project).exclude(state__group__in=CLOSED)
        ids = list(opened.values_list("id", flat=True))
        owners = _owners(project, ids)
        missing = {key for key in ids if not owners[key]}
        inactive = (
            IssueAssignee.objects.filter(
                issue_id__in=missing, workspace_id=workspace_id, project_id=pid, deleted_at__isnull=True
            )
            .order_by()
            .values("issue_id")
            .distinct()
            .count()
        )
        details.append(
            {
                "id": str(pid),
                "name": project.name,
                "identifier": project.identifier,
                "open": len(ids),
                "missing_owners": len(missing),
                "unassigned": len(missing) - inactive,
                "inactive_only": inactive,
            }
        )
        assigned = [key for key, rows in owners.items() if any(row["id"] == str(member_id) for row in rows)]
        for issue in opened.filter(id__in=assigned).select_related("project", "state").order_by("-updated_at")[:40]:
            work.append(_card(issue, owners[issue.id]))
        for row in _open_requests(project).filter(recipient_id=member_id)[:20]:
            requests.append({**_request_card(row), "project_id": str(pid)})
        for row in Update.objects.filter(project_id=pid).select_related("item__state").order_by("-created_at")[:10]:
            if row.item_id and not _live_item(row.item, pid):
                continue
            updates.append(
                {
                    "id": str(row.id),
                    "kind": row.kind or "update",
                    "text": (row.text or "")[:400],
                    "project_id": str(pid),
                }
            )
    return {
        "workspace_id": str(workspace_id),
        "agent_id": str(agent_id),
        "member_id": str(member_id),
        **scope,
        "project_details": details,
        "work": work,
        "requests": requests,
        "updates": updates,
    }


def _brief(scope):
    project = scope["project"]
    now = timezone.now()
    issues = list(
        _issues(project)
        .filter(
            ~Q(state__group__in=CLOSED) | Q(state__group=StateGroup.COMPLETED.value, completed_at__gte=now - RECENT)
        )
        .select_related("state", "project")
        .only(
            "id",
            "sequence_id",
            "name",
            "updated_at",
            "completed_at",
            "project__identifier",
            "state__group",
            "state__name",
        )
        .order_by("sequence_id")
    )
    ids = [issue.id for issue in issues]
    owners = _owners(project, ids)
    steps = {step.issue_id: step for step in _steps(project).select_related("module", "issue__project", "issue__state")}
    plans = {s.module_id: s for s in steps.values() if s.key in PLAN_KEYS}
    briefs = _briefs(project, set(ids) | steps.keys())
    gaps = _dependency_gaps(project, steps, ids)
    open_issues = [issue for issue in issues if issue.state and issue.state.group not in CLOSED]
    stalled, missing_owners, missing_briefs, missing_deps = [], [], [], []
    for issue in open_issues:
        card = _card(issue, owners.get(issue.id, []))
        if issue.updated_at and issue.updated_at <= now - STALL_AFTER:
            stalled.append(card)
        if not owners.get(issue.id):
            missing_owners.append(card)
        step = steps.get(issue.id)
        if step and _brief_missing(issue, step, briefs, plans):
            missing_briefs.append(card)
        if issue.id in gaps:
            missing_deps.append(card)
    completed = [
        _card(issue, owners.get(issue.id, []))
        for issue in issues
        if issue.state
        and issue.state.group == StateGroup.COMPLETED.value
        and issue.completed_at
        and issue.completed_at >= now - RECENT
    ]
    return {
        "project_id": str(project.id),
        "issues": [_card(issue, owners.get(issue.id, [])) for issue in open_issues],
        "stalled": stalled,
        "missing_owners": missing_owners,
        "missing_briefs": missing_briefs,
        "missing_dependencies": missing_deps,
        "qa_gaps": _qa_gaps(project, steps),
        "completed": completed,
        "assets": _asset_needs(project, steps, owners),
    }


def _sweep_project(project_id):
    project = (
        Project.objects.select_related("workspace")
        .filter(pk=project_id, deleted_at__isnull=True, archived_at__isnull=True, workspace__deleted_at__isnull=True)
        .first()
    )
    if not project or not _coordinate(project.id):
        return False
    manager = _coordinator(project, "manager")
    artist = _coordinator(project, "asset")
    from . import agents, linked_reviews, planning, preparation
    from plane.teamflow import pickup

    engineer = _coordinator(project, "engineer")
    reviewer = _coordinator(project, "reviewer")
    if not any((manager, artist, engineer, reviewer)):
        return False
    if manager:
        _digest(project, manager)
        _escalate(project, manager)
    elif artist:
        _escalate(project, artist, kinds=ASSET_KINDS)
    if agents.enabled() and project.id not in _private_ids():
        if manager:
            planning.sweep(project, manager)
        if engineer and not pickup.sweep(project, engineer):
            preparation.sweep(project, engineer)
        if reviewer:
            linked_reviews.sweep(project, reviewer)
    return True


def _digest(project, manager):
    day = timezone.now().astimezone(dt_timezone.utc).date()
    start = datetime.combine(day, time.min, tzinfo=dt_timezone.utc)
    with transaction.atomic():
        Project.objects.select_for_update().filter(pk=project.pk).first()
        if Update.objects.filter(project=project, kind="digest", created_at__gte=start).exists():
            return
        snapshot = _brief({"project": project})
        text = _digest_text(snapshot, day)
        Update.objects.create(project=project, author_id=manager.profile.user_id, text=text, kind="digest")
    refresh(
        project.workspace_id, projects(project.workspace_id).filter(project=project).values_list("member_id", flat=True)
    )


def _digest_text(snapshot, day):
    return (
        f"Daily coordination {day.isoformat()}: "
        f"{len(snapshot['issues'])} open, {len(snapshot['stalled'])} stalled, "
        f"{len(snapshot['missing_owners'])} missing owners, "
        f"{len(snapshot['missing_briefs'])} missing briefs, "
        f"{len(snapshot['missing_dependencies'])} missing dependencies, "
        f"{len(snapshot['qa_gaps'])} QA gaps, "
        f"{sum(len(row['needs']) for row in snapshot['assets'])} asset needs."
    )


def _escalate(project, agent, kinds=None):
    now = timezone.now()
    humans = {
        row.member_id: row.member
        for row in projects(project.workspace_id).filter(project=project, member__is_bot=False).select_related("member")
    }
    profiles = {
        row.user_id: row for row in Profile.objects.filter(workspace_id=project.workspace_id, user_id__in=humans)
    }
    adopted = {step.issue_id: step for step in _active_steps(project)}
    for row in _open_requests(project).select_related(
        "recipient", "issue", "issue__state", "message__author", "message__room"
    ):
        if kinds and row.kind not in kinds:
            continue
        if row.recipient_id not in humans or row.recipient.is_bot:
            continue
        step = adopted.get(row.issue_id)
        if step and not _step_live(step):
            continue
        # An explicit project-pinned work request is sufficient to follow up. It never opts a card into coding.
        if not step and not _live_request(project, row):
            continue
        age = _age(row.created_at, humans[row.recipient_id], profiles.get(row.recipient_id), now)
        kind = row.kind if row.kind in ("question", "asset", "decision") else "question"
        issue_id = str(row.issue_id) if row.issue_id else None
        sender = row.message.author.display_name if row.message.author else "A teammate"
        label = f"{project.identifier}-{row.issue.sequence_id}"
        if 120 <= age < DAY:
            notify(
                project.workspace_id, project.id, row.recipient_id, kind,
                f"{sender} needs your {kind if kind != 'question' else 'answer'} on {label}. "
                "Open the request to reply.",
                issue_id, f"coord:request:{row.id}:first",
            )
        if age >= DAY:
            notify(
                project.workspace_id,
                project.id,
                row.recipient_id,
                kind,
                f"{sender} is still waiting for your reply on {label}.",
                issue_id,
                f"coord:request:{row.id}:day1",
            )
        if age >= 2 * DAY:
            lead = _lead(project, step, humans)
            if lead and lead != row.recipient_id:
                notify(
                    project.workspace_id,
                    project.id,
                    lead,
                    kind,
                    f"{label} needs a lead to follow up on an unanswered {kind}.",
                    issue_id,
                    f"coord:request:{row.id}:day2",
                )


def _scope(project_id, actor_id, admin=False):
    try:
        project_id, actor_id = UUID(str(project_id)), UUID(str(actor_id))
    except (TypeError, ValueError, AttributeError):
        return None
    project = (
        Project.objects.select_related("workspace")
        .filter(pk=project_id, deleted_at__isnull=True, archived_at__isnull=True, workspace__deleted_at__isnull=True)
        .first()
    )
    if not project:
        return None
    membership = (
        projects(project.workspace_id).filter(project=project, member_id=actor_id).select_related("member").first()
    )
    if not membership:
        return None
    if admin:
        if membership.member.is_bot:
            return None
        workspace_admin = WorkspaceMember.objects.filter(
            workspace_id=project.workspace_id, member_id=actor_id, is_active=True, role=ROLE.ADMIN.value
        ).exists()
        if membership.role != ROLE.ADMIN.value and not workspace_admin:
            return None
    return {"project": project, "membership": membership}


def _issues(project):
    return Issue.issue_objects.filter(
        project_id=project.id,
        workspace_id=project.workspace_id,
        deleted_at__isnull=True,
        archived_at__isnull=True,
        is_draft=False,
        project__deleted_at__isnull=True,
    ).exclude(state__group=StateGroup.TRIAGE)


def _steps(project):
    from plane.teamflow.models import FlowStep

    return FlowStep.objects.filter(
        module__project_id=project.id,
        module__workspace_id=project.workspace_id,
        issue__project_id=project.id,
        issue__workspace_id=project.workspace_id,
        issue__deleted_at__isnull=True,
    )


def _active_steps(project):
    return (
        _steps(project)
        .filter(
            module__status=ModuleStatus.IN_PROGRESS,
            module__deleted_at__isnull=True,
            module__archived_at__isnull=True,
            issue__archived_at__isnull=True,
            issue__is_draft=False,
        )
        .exclude(status__in=STOPPED)
        .exclude(issue__state__group__in=CLOSED | {StateGroup.TRIAGE.value})
        .select_related("module", "issue", "issue__state", "issue__project")
    )


def _briefs(project, ids):
    from plane.teamflow.models import Brief

    return {
        row.issue_id: row
        for row in Brief.objects.filter(issue_id__in=ids, project_id=project.id, workspace_id=project.workspace_id)
    }


def _brief_missing(issue, step, briefs, plans):
    row = briefs.get(issue.id)
    if step.key in PLAN_KEYS or not row:
        return not row or not (row.outcome or "").strip() or not (row.acceptance or "").strip()
    plan = plans.get(step.module_id)
    if not plan:
        return False
    source = briefs.get(plan.issue_id)
    return not source or not (source.outcome or "").strip() or not (source.acceptance or "").strip()


def _dependency_gaps(project, steps, ids):
    # A missing/cross-project blocker is unresolved. Never return its contents.
    completed = Issue.issue_objects.filter(
        project_id=project.id,
        workspace_id=project.workspace_id,
        archived_at__isnull=True,
        deleted_at__isnull=True,
        is_draft=False,
        state__group=StateGroup.COMPLETED.value,
    )
    relations = IssueRelation.objects.filter(workspace_id=project.workspace_id, deleted_at__isnull=True)
    gaps = set(
        relations.filter(issue_id__in=ids, relation_type="blocked_by")
        .exclude(related_issue_id__in=completed.values("id"))
        .values_list("issue_id", flat=True)
    )
    if steps:
        # Mirror teamflow.graph.meaningful_links for all steps in one pass.
        linked = set()
        for source, target, kind in relations.filter(
            issue_id__in=steps.keys(),
            related_issue_id__in=steps.keys(),
            relation_type__in=("blocked_by", "relates_to"),
        ).values_list("issue_id", "related_issue_id", "relation_type"):
            if steps[source].module_id == steps[target].module_id:
                linked.add(source)
                if kind == "relates_to":
                    linked.add(target)
        gaps.update(key for key, step in steps.items() if not step.independent and key not in linked)
    return gaps


def _qa_gaps(project, steps):
    gaps = []
    reviews = {
        row.issue_id: row
        for row in scoped_reviews().filter(project_id=project.id, workspace_id=project.workspace_id)
    }
    # Pinned release reviews can be enrolled directly, without a template.
    candidates = {pk: step.issue for pk, step in steps.items() if step.key == "review"}
    candidates.update({pk: review.issue for pk, review in reviews.items()})
    for issue_id, issue in candidates.items():
        if not issue or issue.deleted_at or issue.is_draft or (issue.state and issue.state.group in CLOSED):
            continue
        review = reviews.get(issue_id)
        reasons = []
        if review is None:
            reasons.append("missing review")
        else:
            if review.paused:
                reasons.append("paused")
            if review.reason:
                reasons.append("unchecked")
            build = review.builds.filter(superseded_at__isnull=True, approved_at__isnull=True).first()
            if build is None:
                reasons.append("no current build")
            elif build.checks.filter(revised_at__isnull=True, status__in=OPEN_GAPS).exists():
                reasons.append("open checks")
        if reasons:
            gaps.append({**_card(issue), "reasons": reasons})
    return gaps


def _asset_needs(project, steps, owners):
    grouped = {}
    for row in (
        _open_requests(project).filter(kind="asset").select_related("recipient", "issue__project", "issue__state")
    ):
        if row.recipient.is_bot:
            continue
        owner_id = str(row.recipient_id)
        grouped.setdefault(owner_id, {"owner_id": owner_id, "owner": _name(row.recipient), "needs": []})
        grouped[owner_id]["needs"].append(
            {
                "kind": "request",
                "request_id": str(row.id),
                "issue": _card(row.issue) if row.issue_id and _live_item(row.issue, project.id) else None,
            }
        )
    attached = set(
        FileAsset.objects.filter(
            project_id=project.id,
            workspace_id=project.workspace_id,
            entity_type=FileAsset.EntityTypeContext.ISSUE_ATTACHMENT,
            is_deleted=False,
            is_archived=False,
            is_uploaded=True,
        ).values_list("issue_id", flat=True)
    )
    for issue_id, step in steps.items():
        if step.key not in ASSET_KEYS or issue_id in attached:
            continue
        issue = step.issue
        if not issue or issue.deleted_at or (issue.state and issue.state.group in CLOSED):
            continue
        people = owners.get(issue_id) or [{"id": "", "name": "Unassigned"}]
        for person in people:
            owner_id = person["id"] or "unassigned"
            grouped.setdefault(owner_id, {"owner_id": person["id"], "owner": person["name"], "needs": []})
            grouped[owner_id]["needs"].append({"kind": "attachment", "issue": _card(issue, owners.get(issue_id, []))})
    return [grouped[key] for key in sorted(grouped)]


def _open_requests(project):
    return Request.objects.filter(
        resolved_at__isnull=True,
        message__deleted=False,
        message__room__workspace_id=project.workspace_id,
        message__room__project_id=project.id,
        issue__project_id=project.id,
        issue__workspace_id=project.workspace_id,
        issue__deleted_at__isnull=True,
        issue__archived_at__isnull=True,
        issue__is_draft=False,
    ).exclude(issue__state__group=StateGroup.TRIAGE)


def _live_request(project, row):
    from .agents import eligible

    if (row.message.room.kind != "direct" or row.message.room.purpose != "work"
            or row.message.item_id != row.issue_id or not row.issue.state or row.issue.state.group in CLOSED):
        return False
    if _steps(project).filter(issue_id=row.issue_id).exists():
        return False  # paused, taken over or otherwise excluded from the active step list
    if not eligible(project.workspace_id, project.pk).filter(
        profile__user_id=row.message.author_id, permissions__contains=["coordinate"]
    ).exists():
        return False
    if not row.message.room.participants.filter(user=row.recipient).exists():
        return False
    links = ModuleIssue.objects.filter(project=project, issue_id=row.issue_id)
    if links.exclude(
        module__status=ModuleStatus.IN_PROGRESS, module__archived_at=None, module__deleted_at=None
    ).exists():
        return False
    return not Review.objects.filter(issue_id=row.issue_id, paused=True).exists()


def reminder_current(alert):
    parts = alert.key.split(":")
    if len(parts) != 4 or not alert.project_id or not _coordinate(alert.project_id):
        return False
    try:
        request_id = UUID(parts[2])
    except ValueError:
        return False
    row = _open_requests(alert.project).filter(pk=request_id, issue_id=alert.issue_id).first()
    if not row or not projects(alert.workspace_id).filter(project=alert.project, member=row.recipient).exists():
        return False
    step = _active_steps(alert.project).filter(issue_id=row.issue_id).first()
    if not step and not _live_request(alert.project, row):
        return False
    return alert.recipient_id == row.recipient_id or (
        parts[3] == "day2" and alert.recipient_id == _lead(alert.project, step, {alert.recipient_id})
    )


def _owners(project, ids):
    allowed = set(projects(project.workspace_id).filter(project=project).values_list("member_id", flat=True))
    owners = {issue_id: [] for issue_id in ids}
    for issue_id, user_id, name in IssueAssignee.objects.filter(
        issue_id__in=ids, project_id=project.id, deleted_at__isnull=True, assignee_id__in=allowed
    ).values_list("issue_id", "assignee_id", "assignee__display_name"):
        owners[issue_id].append({"id": str(user_id), "name": (name or "").strip() or "Member"})
    return owners


def _card(issue, owners=None):
    if issue is None:
        return None
    return {
        "id": str(issue.id),
        "identifier": f"{issue.project.identifier}-{issue.sequence_id}",
        "name": issue.name,
        "state": issue.state.name if issue.state_id and issue.state else "",
        "owners": owners if owners is not None else [],
        "project_id": str(issue.project_id),
    }


def _request_card(row):
    return {
        "id": str(row.id),
        "kind": row.kind,
        "issue_id": str(row.issue_id) if row.issue_id else "",
        "created_at": row.created_at.isoformat() if row.created_at else "",
    }


def _live_item(issue, project_id):
    return bool(
        issue
        and issue.project_id == project_id
        and not issue.deleted_at
        and not issue.archived_at
        and not issue.is_draft
        and issue.state_id
        and issue.state.group != StateGroup.TRIAGE.value
    )


def _name(user):
    return ((user.display_name if user else "") or "").strip() or "Member"


def _enabled_projects():
    try:
        settings = json.loads(os.getenv("TEAM_QA_PROJECTS", "{}"))
    except (TypeError, ValueError):
        return []
    if not isinstance(settings, dict):
        return []
    enabled = []
    for key, value in settings.items():
        if isinstance(value, dict) and value.get("coordinate") is True:
            try:
                enabled.append(UUID(str(key)))
            except (TypeError, ValueError):
                continue
    return enabled


def _coordinate(project_id):
    return project_id in set(_enabled_projects())


def _coordinator(project, role):
    members = projects(project.workspace_id).filter(project=project).values("member_id")
    owners = active(project.workspace_id).filter(member__is_bot=False, role=ROLE.ADMIN.value).values("member_id")
    matches = list(
        Agent.objects.filter(
            profile__workspace_id=project.workspace_id,
            profile__user__is_bot=True,
            profile__user_id__in=members,
            owner_id__in=owners,
            role=role,
            paused=False,
            permissions__contains=["coordinate"],
            projects=project.id,
        ).select_related("profile", "profile__user")[:2]
    )
    return matches[0] if len(matches) == 1 else None


def _step_live(step):
    if step.status in STOPPED or not step.module or step.module.status != ModuleStatus.IN_PROGRESS:
        return False
    if step.module.deleted_at or step.module.archived_at:
        return False
    issue = step.issue
    return bool(issue and not issue.deleted_at and not issue.archived_at and not issue.is_draft)


def _lead(project, step, humans):
    for candidate in (step.module.lead_id if step and step.module else None, project.project_lead_id):
        if candidate in humans:
            return candidate
    return None


def _age(start, user, profile, now):
    local_now = _local(user, profile, now)
    local_start = (
        start.astimezone(local_now.tzinfo) if timezone.is_aware(start) else start.replace(tzinfo=local_now.tzinfo)
    )
    return working_minutes(local_start, local_now)


def _local(user, profile, now):
    name = (profile.timezone if profile and profile.timezone else None) or getattr(user, "user_timezone", None) or "UTC"
    try:
        zone = ZoneInfo(name)
    except (ValueError, ZoneInfoNotFoundError):
        zone = ZoneInfo("UTC")
    if timezone.is_naive(now):
        now = timezone.make_aware(now, dt_timezone.utc)
    return now.astimezone(zone)


def _overlap(workspace_id, agent, member_id):
    private = _private_ids()
    agent_projects = set(
        projects(workspace_id).filter(member_id=agent.profile.user_id).values_list("project_id", flat=True)
    )
    configured = {project.id for project in agent.projects.all()}
    if configured:
        agent_projects &= configured
    member_projects = set(projects(workspace_id).filter(member_id=member_id).values_list("project_id", flat=True))
    return (agent_projects & member_projects) - private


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
