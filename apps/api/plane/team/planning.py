# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Recurring project-manager questions. One focused ask per sweep, two per UTC day."""

import os
from datetime import datetime, time, timedelta, timezone as dt_timezone
from uuid import UUID

from django.db import transaction
from django.db.models import Q
from django.utils import timezone

from plane.db.models import Issue, IssueAssignee, IssueRelation, Module, ModuleIssue, Project
from plane.db.models.module import ModuleStatus
from plane.db.models.state import StateGroup

from .access import projects
from .agents import ask, eligible, nonce
from .models import Agent, Message, Request, Update

CLOSED = {StateGroup.COMPLETED.value, StateGroup.CANCELLED.value}
PLAN_KEYS = {"planning", "investigation"}
PLAN_NAMES = {"planning", "investigation"}
STOPPED = {"paused", "cancelled", "manual", "failed"}
RECENT = timedelta(days=7)
DAY_LIMIT = 2
VALUE = {"acceptance": 40, "planning": 30, "dependency": 20, "ownership": 10}


def sweep(project, manager):
    """Ask the single highest-value planning question for this project. Lead calls this each coordination sweep."""
    project = _project(project)
    manager = _manager(project, manager)
    if not project or not manager:
        return None
    with transaction.atomic():
        locked = (
            Project.objects.select_for_update()
            .filter(pk=project.pk, deleted_at__isnull=True, archived_at__isnull=True)
            .first()
        )
        if not locked:
            return None
        if _asked_today(project, manager) >= DAY_LIMIT:
            return None
        gap = _best(project, manager)
        if not gap:
            return None
        return ask(
            project.workspace_id,
            project.id,
            manager.profile.user_id,
            gap["recipient"],
            gap["text"],
            gap["issue_id"],
            kind="question",
            key=gap["key"],
        )


def _project(project):
    try:
        pk = project.pk if isinstance(project, Project) else UUID(str(project))
    except (TypeError, ValueError, AttributeError):
        return None
    row = (
        Project.objects.select_related("workspace")
        .filter(pk=pk, deleted_at__isnull=True, archived_at__isnull=True, workspace__deleted_at__isnull=True)
        .first()
    )
    if not row or not row.workspace_id:
        return None
    if row.id in _private_ids():
        return None
    return row


def _manager(project, manager):
    if not project or not isinstance(manager, Agent):
        return None
    current = (
        eligible(project.workspace_id, project.id)
        .filter(pk=manager.pk, role="manager", permissions__contains=["coordinate"])
        .select_related("profile", "profile__user")
        .first()
    )
    if not current or current.paused or not current.profile.user.is_bot:
        return None
    return current


def _asked_today(project, manager):
    start = datetime.combine(timezone.now().astimezone(dt_timezone.utc).date(), time.min, tzinfo=dt_timezone.utc)
    return Request.objects.filter(
        message__author_id=manager.profile.user_id,
        message__deleted=False,
        message__room__workspace_id=project.workspace_id,
        message__room__project_id=project.id,
        message__room__purpose="work",
        created_at__gte=start,
    ).count()


def _best(project, manager):
    humans = _humans(project)
    if not humans:
        return None
    modules = list(
        Module.objects.filter(
            project_id=project.id,
            workspace_id=project.workspace_id,
            status=ModuleStatus.IN_PROGRESS,
            deleted_at__isnull=True,
            archived_at__isnull=True,
        )
    )
    recent = _recent_items(project)
    issues = _scope(project, modules, recent)
    if not issues and not modules:
        return None
    module_cards = _module_cards(project, modules)
    ids = list({issue.id for issue in issues} | {issue.id for rows in module_cards.values() for issue in rows})
    owners = _owners(project, [issue.id for issue in issues], humans)
    steps = _steps(project, ids)
    briefs = _briefs(project, [issue.id for issue in issues])
    links = _links(project, [issue.id for issue in issues])
    linked = _module_links(project, steps)
    busy = _busy(project, ids)
    placed = _placed(project, modules)
    gaps = []
    by_module = {}
    live = {}
    for issue in issues:
        if not _open(issue):
            continue
        live[issue.id] = issue
        step = steps.get(issue.id)
        if step and step.status in STOPPED:
            continue
        module = placed.get(issue.id)
        if module:
            by_module.setdefault(module.id, []).append(issue)
        gaps.extend(_issue_gaps(project, issue, module, owners, steps, briefs, links, linked, recent))
    module_steps = steps
    for module in modules:
        gaps.extend(
            _module_gaps(
                project,
                module,
                by_module.get(module.id, []),
                module_cards.get(module.id, []),
                module_steps,
                recent,
            )
        )
    asked = _asked(project, manager, [gap["key"] for gap in gaps])
    ranked = []
    for gap in gaps:
        issue = live.get(gap["issue_id"])
        if not issue or gap["issue_id"] in busy or gap["key"] in asked:
            continue
        recipient = _recipient(project, gap, humans, owners)
        if not recipient:
            continue
        ranked.append({**gap, "recipient": recipient})
    if not ranked:
        return None
    ranked.sort(key=lambda row: (-row["score"], -row["fresh"], str(row["issue_id"])))
    return ranked[0]


def _scope(project, modules, recent):
    module_ids = [module.id for module in modules]
    linked = set(
        ModuleIssue.objects.filter(
            project_id=project.id,
            workspace_id=project.workspace_id,
            module_id__in=module_ids,
            deleted_at__isnull=True,
            issue__deleted_at__isnull=True,
        ).values_list("issue_id", flat=True)
    )
    cutoff = timezone.now() - RECENT
    return list(
        Issue.issue_objects.filter(
            project_id=project.id,
            workspace_id=project.workspace_id,
            deleted_at__isnull=True,
            archived_at__isnull=True,
            is_draft=False,
        )
        .exclude(state__group__in=CLOSED)
        .filter(
            Q(id__in=linked) | Q(state__group=StateGroup.STARTED.value) | Q(id__in=recent) | Q(updated_at__gte=cutoff)
        )
        .select_related("state", "project")
    )


def _issue_gaps(project, issue, module, owners, steps, briefs, links, linked, recent):
    gaps = []
    if not _open(issue):
        return gaps
    step = steps.get(issue.id)
    if step and step.status in STOPPED:
        return gaps
    label = _label(issue)
    state = issue.state.name if issue.state_id and issue.state else "open"
    module_name = module.name if module else "no module"
    evidence = f"{label} is {state} in {module_name}."
    fresh = _fresh(issue, recent)
    started = bool(issue.state_id and issue.state and issue.state.group == StateGroup.STARTED.value)
    plan = _is_plan(issue, step)
    if plan and _acceptance_missing(issue, step, briefs):
        gaps.append(
            _gap(
                "acceptance",
                issue,
                module,
                f"{evidence} Planning has no recorded acceptance check. What result proves this work is done?",
                fresh,
                started,
            )
        )
    if not owners.get(issue.id) and (started or (module and fresh)):
        gaps.append(
            _gap(
                "ownership",
                issue,
                module,
                f"{evidence} No current project member owns this card. Who should own {label}?",
                fresh,
                started,
            )
        )
    blocker = links.get(issue.id)
    if blocker:
        gaps.append(
            _gap(
                "dependency",
                issue,
                module,
                f"{evidence} {blocker} Is that still the blocker, or should the dependency change?",
                fresh,
                started,
            )
        )
    elif step and not step.independent and module and issue.id not in linked:
        gaps.append(
            _gap(
                "dependency",
                issue,
                module,
                f"{evidence} This stage has no linked dependency. "
                f"Which card should {label} depend on?",
                fresh,
                started,
            )
        )
    return gaps


def _module_cards(project, modules):
    module_ids = [module.id for module in modules]
    links = ModuleIssue.objects.filter(
        project_id=project.id,
        workspace_id=project.workspace_id,
        module_id__in=module_ids,
        deleted_at__isnull=True,
        issue__deleted_at__isnull=True,
        issue__archived_at__isnull=True,
        issue__is_draft=False,
    ).values_list("module_id", "issue_id")
    issue_ids = {issue_id for _, issue_id in links}
    issues = {
        issue.id: issue
        for issue in Issue.issue_objects.filter(pk__in=issue_ids, project_id=project.id)
        .exclude(state__group=StateGroup.CANCELLED.value)
        .select_related("state", "project")
    }
    grouped = {module.id: [] for module in modules}
    for module_id, issue_id in links:
        issue = issues.get(issue_id)
        if issue:
            grouped[module_id].append(issue)
    return grouped


def _module_gaps(project, module, cards, history, steps, recent):
    cards = [issue for issue in cards if _open(issue)]
    if not cards:
        return []
    plans = [issue for issue in history if _is_plan(issue, steps.get(issue.id))]
    started = [
        issue for issue in cards if issue.state_id and issue.state and issue.state.group == StateGroup.STARTED.value
    ]
    pin = max(started or cards, key=lambda issue: issue.updated_at or issue.created_at)
    if not _open(pin):
        return []
    fresh = max((_fresh(issue, recent) for issue in cards), default=0)
    gaps = []
    if not plans:
        gaps.append(
            _gap(
                "planning",
                pin,
                module,
                f"Module {module.name} is in progress "
                f"and no Planning or Investigation card. "
                f"{_label(pin)} is {pin.state.name if pin.state_id and pin.state else 'open'}. "
                f"Which card records the outcome and acceptance for {module.name}?",
                fresh,
                bool(started),
                key=f"nora:{project.id}:{module.id}:planning",
            )
        )
        return gaps
    open_plans = [issue for issue in plans if _open(issue)]
    if not open_plans:
        return gaps
    plan = open_plans[0]
    later = [issue for issue in started if issue.id != plan.id]
    if later and plan.state_id and plan.state and plan.state.group != StateGroup.STARTED.value:
        gaps.append(
            _gap(
                "planning",
                plan,
                module,
                f"{_label(plan)} is {plan.state.name if plan.state else 'open'} while {_label(later[0])} is "
                f"{later[0].state.name if later[0].state_id and later[0].state else 'open'} in {module.name}. "
                f"Is planning finished, or what still needs a decision?",
                _fresh(plan, recent),
                True,
            )
        )
    return gaps


def _gap(kind, issue, module, text, fresh, started, key=None):
    score = VALUE[kind] + (8 if started else 0) + fresh
    return {
        "kind": kind,
        "issue_id": issue.id,
        "module": module,
        "text": text,
        "score": score,
        "fresh": fresh,
        "key": key or f"nora:{issue.project_id}:{issue.id}:{kind}",
    }


def _recipient(project, gap, humans, owners):
    for row in owners.get(gap["issue_id"], []):
        if row in humans:
            return row
    module = gap.get("module")
    if module and module.lead_id in humans:
        return module.lead_id
    return project.project_lead_id if project.project_lead_id in humans else None


def _humans(project):
    return {
        row.member_id: row.member
        for row in projects(project.workspace_id)
        .filter(project=project, member__is_bot=False)
        .select_related("member")
    }


def _owners(project, ids, humans):
    allowed = set(humans)
    owners = {issue_id: [] for issue_id in ids}
    if not ids:
        return owners
    for issue_id, user_id in IssueAssignee.objects.filter(
        issue_id__in=ids, project_id=project.id, deleted_at__isnull=True, assignee_id__in=allowed
    ).values_list("issue_id", "assignee_id"):
        owners[issue_id].append(user_id)
    return owners


def _steps(project, ids):
    from plane.teamflow.models import FlowStep

    if not ids:
        return {}
    return {
        row.issue_id: row
        for row in FlowStep.objects.filter(
            issue_id__in=ids,
            module__project_id=project.id,
            module__workspace_id=project.workspace_id,
            issue__project_id=project.id,
        ).select_related("module")
    }


def _briefs(project, ids):
    from plane.teamflow.models import Brief

    if not ids:
        return {}
    return {
        row.issue_id: row
        for row in Brief.objects.filter(issue_id__in=ids, project_id=project.id, workspace_id=project.workspace_id)
    }


def _links(project, ids):
    if not ids:
        return {}
    relations = list(
        IssueRelation.objects.filter(
            workspace_id=project.workspace_id,
            deleted_at__isnull=True,
            issue_id__in=ids,
            relation_type="blocked_by",
        ).values_list("issue_id", "related_issue_id")
    )
    related_ids = {related_id for _, related_id in relations}
    related = {
        issue.id: issue
        for issue in Issue.issue_objects.filter(pk__in=related_ids, project_id=project.id).select_related(
            "project", "state"
        )
    }
    gaps = {}
    for issue_id, related_id in relations:
        row = related.get(related_id)
        if row and row.state_id and row.state and row.state.group == StateGroup.COMPLETED.value:
            continue
        if row:
            gaps[issue_id] = f"{_label(row)} is not completed."
        else:
            gaps[issue_id] = "A blocker is missing or outside this project."
    return gaps


def _module_links(project, steps):
    linked = set()
    ids = list(steps)
    if not ids:
        return linked
    for source, target, kind in IssueRelation.objects.filter(
        workspace_id=project.workspace_id,
        deleted_at__isnull=True,
        relation_type__in=("blocked_by", "relates_to"),
        issue_id__in=ids,
        related_issue_id__in=ids,
    ).values_list("issue_id", "related_issue_id", "relation_type"):
        left = steps.get(source)
        right = steps.get(target)
        if not left or not right or left.module_id != right.module_id:
            continue
        linked.add(source)
        if kind == "relates_to":
            linked.add(target)
    return linked


def _busy(project, ids):
    if not ids:
        return set()
    return set(
        Request.objects.filter(
            resolved_at__isnull=True,
            message__deleted=False,
            message__room__workspace_id=project.workspace_id,
            message__room__project_id=project.id,
            issue_id__in=ids,
        ).values_list("issue_id", flat=True)
    )


def _asked(project, manager, keys):
    if not keys:
        return set()
    by_nonce = {nonce(key): key for key in keys}
    found = Message.objects.filter(
        author_id=manager.profile.user_id,
        client_id__in=by_nonce,
        deleted=False,
        room__workspace_id=project.workspace_id,
        room__project_id=project.id,
    ).values_list("client_id", flat=True)
    return {by_nonce[client_id] for client_id in found if client_id in by_nonce}


def _recent_items(project):
    return set(
        Update.objects.filter(project_id=project.id, created_at__gte=timezone.now() - RECENT, item_id__isnull=False)
        .exclude(kind="digest")
        .values_list("item_id", flat=True)
    )


def _placed(project, modules):
    ids = {module.id: module for module in modules}
    placed = {}
    for issue_id, module_id in (
        ModuleIssue.objects.filter(
            project_id=project.id,
            workspace_id=project.workspace_id,
            module_id__in=ids,
            deleted_at__isnull=True,
        )
        .order_by("created_at")
        .values_list("issue_id", "module_id")
    ):
        placed.setdefault(issue_id, ids[module_id])
    return placed


def _is_plan(issue, step):
    if step and step.key in PLAN_KEYS:
        return True
    return (issue.name or "").strip().casefold() in PLAN_NAMES


def _acceptance_missing(issue, step, briefs):
    row = briefs.get(issue.id)
    if row:
        missing_acceptance = not (row.acceptance or "").strip()
        missing_outcome = bool(step and step.key in PLAN_KEYS and not (row.outcome or "").strip())
        return missing_acceptance or missing_outcome
    # Avoid repeated questions when legacy planning notes already contain the criteria.
    return not (issue.description_stripped or "").strip()


def _fresh(issue, recent):
    score = 0
    if issue.updated_at and issue.updated_at >= timezone.now() - RECENT:
        score += 4
    if issue.id in recent:
        score += 2
    return score


def _label(issue):
    return f"{issue.project.identifier}-{issue.sequence_id}"


def _open(issue):
    if not issue or issue.deleted_at or issue.archived_at or issue.is_draft:
        return False
    return not (issue.state_id and issue.state and issue.state.group in CLOSED)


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
