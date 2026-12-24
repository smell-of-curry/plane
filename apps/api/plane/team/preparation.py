# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Idle engineer preparation. Project-visible cards only. Never assign, code, DM, or authorize a brief."""

import hashlib
import os
import re
from datetime import timedelta
from uuid import UUID

from django.db import transaction
from django.db.models import F, Q, Window
from django.db.models.functions import RowNumber
from django.utils.timezone import now

from plane.db.models import Issue, IssueAssignee, IssueComment, IssueLink, ModuleIssue, Project
from plane.db.models.module import ModuleStatus
from plane.db.models.state import StateGroup
from plane.teamflow.models import FlowStep
from plane.teamqa.models import Review

from . import agents, inference
from .access import projects, refresh
from .inference import Invalid
from .models import Agent, Job, Update

KIND = "preparation"
DAILY = 4
DETAIL = 40
SUMMARY = 800
OPEN = (StateGroup.UNSTARTED.value, StateGroup.STARTED.value)
STAGES = {
    "planning",
    "investigation",
    "modeling",
    "assets",
    "coding",
    "res integration",
    "review",
    "qa",
    "testing",
}
WORK_TYPES = {"bug", "defect", "feature", "task", "story", "implementation", "improvement", "chore"}
SKIP_TYPES = {"epic", "qa", "review", "documentation", "doc"}
PRIORITY = {"urgent": 0, "high": 1, "medium": 2, "low": 3, "none": 4}
PR_LINK = re.compile(r"/(?:pulls|pull|merge_requests)/", re.I)
BUGGY = re.compile(r"\b(bug|defect|crash|regression|fix|implement|feature|add|support)\b", re.I)
STOPPED = ("paused", "cancelled", "manual", "failed", "delivered")
LIVE = ("pending", "running")


def sweep(project, engineer):
    """Enqueue at most one preparation job when this engineer has no ready coding task."""
    project = _project(project)
    if not project or not _engineer(project, engineer) or not agents.enabled():
        return None
    live = Job.objects.filter(agent=engineer, project_id=project.id, kind=KIND, status__in=LIVE).first()
    if live:
        return live
    if _busy_work(project, engineer) or _today(project, engineer) >= DAILY:
        return None
    issue = _pick(project)
    if not issue:
        return None
    token = _change(issue)
    return agents.submit(engineer, _key(project, issue, token), KIND, project.id, issue.id, {"change": token})


def allowed(job):
    if not job or job.kind != KIND or not agents.enabled():
        return False
    agent = (
        agents.eligible(job.agent.profile.workspace_id, job.project_id)
        .filter(pk=job.agent_id, role="engineer", permissions__contains=["work"])
        .first()
    )
    if not agent or agent.paused:
        return False
    project = _project(job.project_id)
    issue = _issue(job)
    if not project or not issue or not _member(project, agent):
        return False
    if _private(project.id) or _busy_work(project, agent):
        return False
    ctx = job.context if isinstance(job.context, dict) else {}
    return _candidate(project, issue) and ctx.get("change") == _change(issue)


def _fence(job):
    from .runtime import Stale

    current = (
        Job.objects.select_related("agent__profile__user")
        .filter(id=job.id, status="running", attempts=job.attempts)
        .first()
    )
    if not current or not allowed(current):
        raise Stale()
    return current


def perform(job):
    job = _fence(job)
    project = _project(job.project_id)
    issue = _issue(job)
    data = _payload(project, issue)
    existing = (
        Update.objects.filter(
            project=project,
            author_id=job.agent.profile.user_id,
            item=issue,
            kind=KIND,
            created_at__gte=job.created_at,
        )
        .order_by("created_at")
        .first()
    )
    if existing:
        return True, {"summary": existing.text, "update": str(existing.id), "issue_id": str(issue.id)}
    job = _fence(job)
    answer = inference.decide(job, data, 0)
    job = _fence(job)
    summary = _summary(answer)
    text = f"{data['item']['identifier']}: {summary}"
    with transaction.atomic():
        job = _fence(job)
        existing = (
            Update.objects.filter(
                project=project,
                author_id=job.agent.profile.user_id,
                item=issue,
                kind=KIND,
                created_at__gte=job.created_at,
            )
            .order_by("created_at")
            .first()
        )
        if existing:
            return True, {"summary": summary, "update": str(existing.id), "issue_id": str(issue.id)}
        update = Update.objects.create(
            project=project,
            author_id=job.agent.profile.user_id,
            item=issue,
            kind=KIND,
            text=text,
        )
        refresh(
            project.workspace_id,
            projects(project.workspace_id).filter(project=project).values_list("member_id", flat=True),
        )
    return True, {"summary": summary, "update": str(update.id), "issue_id": str(issue.id)}


def _project(project):
    if isinstance(project, Project):
        row = project
    else:
        try:
            row = Project.objects.filter(pk=UUID(str(project))).first()
        except (TypeError, ValueError, AttributeError):
            return None
    if not row or row.deleted_at or row.archived_at or (row.workspace_id and row.workspace.deleted_at):
        return None
    if _private(row.id):
        return None
    return row


def _engineer(project, engineer):
    if not isinstance(engineer, Agent) or engineer.role != "engineer" or engineer.paused:
        return False
    if not isinstance(engineer.permissions, list) or "work" not in engineer.permissions:
        return False
    current = agents.eligible(project.workspace_id, project.id).filter(pk=engineer.pk).first()
    return bool(current and _member(project, current))


def _member(project, engineer):
    user_id = engineer.profile.user_id
    if not projects(project.workspace_id).filter(project=project, member_id=user_id).exists():
        return False
    configured = {row.id for row in engineer.projects.all()}
    return not configured or project.id in configured


def _issue(job):
    if not job.issue_id or not job.project_id:
        return None
    return (
        Issue.issue_objects.filter(
            pk=job.issue_id,
            project_id=job.project_id,
            workspace_id=job.agent.profile.workspace_id,
            project__workspace_id=job.agent.profile.workspace_id,
        )
        .select_related("state", "project", "type")
        .first()
    )


def _busy_work(project, engineer):
    if Job.objects.filter(agent=engineer, kind="work", status__in=LIVE).exists():
        return True
    return _ready_coding(project, engineer)


def _ready_coding(project, engineer):
    from plane.teamflow.context import Hold, snapshot

    steps = (
        FlowStep.objects.filter(
            agent_id=engineer.profile.user_id,
            role="engineer",
            module__project_id=project.id,
            module__workspace_id=project.workspace_id,
            module__status=ModuleStatus.IN_PROGRESS,
            module__deleted_at=None,
            module__archived_at=None,
            issue__project_id=project.id,
            issue__deleted_at=None,
        )
        .exclude(status__in=STOPPED)
        .select_related("issue", "issue__state", "issue__project", "module")
    )
    for step in steps:
        try:
            snapshot(step)
            return True
        except Hold:
            continue
    return False


def _today(project, engineer):
    since = now() - timedelta(days=1)
    jobs = Job.objects.filter(agent=engineer, project_id=project.id, kind=KIND, created_at__gte=since).exclude(
        status="cancelled"
    )
    posts = Update.objects.filter(project=project, author_id=engineer.profile.user_id, kind=KIND, created_at__gte=since)
    return max(jobs.count(), posts.count())


def _pick(project):
    issues = list(_open(project))
    facts = _facts(project, issues)
    ranked = []
    for issue in issues:
        if not _candidate(project, issue, facts) or _seen(project, issue, facts):
            continue
        ranked.append(
            (
                PRIORITY.get(issue.priority, 4),
                -(issue.updated_at.timestamp() if issue.updated_at else 0),
                issue.sequence_id,
                issue,
            )
        )
    ranked.sort(key=lambda row: row[:3])
    return ranked[0][3] if ranked else None


def _open(project):
    return (
        Issue.issue_objects.filter(
            workspace_id=project.workspace_id,
            project_id=project.id,
            project__workspace_id=project.workspace_id,
            deleted_at=None,
            archived_at=None,
            is_draft=False,
            state__deleted_at=None,
            state__group__in=OPEN,
        )
        .select_related("state", "project", "type")
        .order_by("-updated_at")
    )


def _facts(project, issues):
    ids = [issue.id for issue in issues]
    empty = {
        "flow": set(),
        "review": set(),
        "assigned": set(),
        "pr": set(),
        "held": set(),
        "comments": {},
        "tokens": {},
        "seen": set(),
    }
    if not ids:
        return empty
    flow = set(FlowStep.objects.filter(issue_id__in=ids).values_list("issue_id", flat=True))
    review = set(Review.objects.filter(pk__in=ids).values_list("pk", flat=True))
    assigned = set(IssueAssignee.objects.filter(issue_id__in=ids, deleted_at=None).values_list("issue_id", flat=True))
    pr = set()
    for issue_id, url in IssueLink.objects.filter(issue_id__in=ids).values_list("issue_id", "url"):
        if PR_LINK.search(url or ""):
            pr.add(issue_id)
    held = set(
        ModuleIssue.objects.filter(
            issue_id__in=ids,
            project_id=project.id,
            workspace_id=project.workspace_id,
            deleted_at=None,
            module__deleted_at=None,
        )
        .filter(Q(module__status=ModuleStatus.PAUSED) | Q(module__archived_at__isnull=False))
        .values_list("issue_id", flat=True)
    )
    # Select up to six recent project comments for each eligible card.
    raw = {issue_id: [] for issue_id in ids}
    for issue_id, text in (
        IssueComment.objects.filter(
            issue_id__in=ids,
            project_id=project.id,
            workspace_id=project.workspace_id,
            deleted_at=None,
            access="INTERNAL",
        )
        .annotate(position=Window(RowNumber(), partition_by=F("issue_id"), order_by=F("created_at").desc()))
        .filter(position__lte=6)
        .order_by("issue_id", "-created_at")
        .values_list("issue_id", "comment_stripped")
    ):
        if len(raw[issue_id]) < 6:
            raw[issue_id].append(text)
    comments = {
        issue_id: [text.strip()[:400] for text in reversed(rows) if text and text.strip()]
        for issue_id, rows in raw.items()
    }
    latest = {}
    for issue_id, stamp, body in (
        IssueComment.objects.filter(issue_id__in=ids, deleted_at=None, access="INTERNAL")
        .order_by("issue_id", "-updated_at")
        .distinct("issue_id")
        .values_list("issue_id", "updated_at", "comment_stripped")
    ):
        if issue_id not in latest:
            latest[issue_id] = (stamp, body)
    tokens = {issue.id: _change(issue, latest.get(issue.id)) for issue in issues}
    keys = [_key(project, issue, tokens[issue.id]) for issue in issues]
    seen = set(Job.objects.filter(key__in=keys).values_list("key", flat=True))
    return {
        "flow": flow,
        "review": review,
        "assigned": assigned,
        "pr": pr,
        "held": held,
        "comments": comments,
        "tokens": tokens,
        "seen": seen,
    }


def _candidate(project, issue, facts=None):
    if not issue or issue.project_id != project.id or issue.workspace_id != project.workspace_id:
        return False
    if not issue.state_id or issue.state.group not in OPEN:
        return False
    if (issue.name or "").strip().casefold() in STAGES:
        return False
    facts = facts if facts is not None else _facts(project, [issue])
    if issue.id in facts["held"] or issue.id in facts["flow"] or issue.id in facts["review"]:
        return False
    if issue.id in facts["assigned"] or issue.id in facts["pr"]:
        return False
    if not _work_kind(issue) or not _detail(issue, facts["comments"].get(issue.id)):
        return False
    return True


def _work_kind(issue):
    kind = (issue.type.name if issue.type_id and issue.type else "").strip().casefold()
    if kind in SKIP_TYPES or (issue.type_id and issue.type and issue.type.is_epic):
        return False
    if kind in WORK_TYPES:
        return True
    blob = f"{issue.name or ''} {issue.description_stripped or ''}"
    return bool(BUGGY.search(blob)) or not kind


def _detail(issue, comments=None):
    text = " ".join((issue.description_stripped or "").split())
    if len(text) >= DETAIL:
        return True
    rows = comments if comments is not None else _comments(issue)
    return len(" ".join(" ".join(rows).split())) >= DETAIL


def _comments(issue):
    rows = (
        IssueComment.objects.filter(
            issue_id=issue.id,
            project_id=issue.project_id,
            workspace_id=issue.workspace_id,
            deleted_at=None,
            access="INTERNAL",
        )
        .order_by("-created_at")
        .values_list("comment_stripped", flat=True)[:6]
    )
    return [text.strip()[:400] for text in reversed(list(rows)) if text and text.strip()]


def _seen(project, issue, facts=None):
    if facts is not None:
        token = facts["tokens"].get(issue.id) or _change(issue)
        return _key(project, issue, token) in facts["seen"]
    token = _change(issue)
    return Job.objects.filter(key=_key(project, issue, token)).exists()


def _key(project, issue, token):
    return f"{KIND}:{project.id}:{issue.id}:{token}"


def _change(issue, latest=False):
    if latest is False:
        latest = (
            IssueComment.objects.filter(issue_id=issue.id, deleted_at=None, access="INTERNAL")
            .order_by("-updated_at")
            .values_list("updated_at", "comment_stripped")
            .first()
        )
    stamp = latest[0].isoformat() if latest and latest[0] else ""
    body = latest[1] if latest else ""
    raw = "|".join(
        (
            issue.updated_at.isoformat() if issue.updated_at else "",
            issue.name or "",
            issue.description_stripped or "",
            stamp,
            body or "",
        )
    )
    return hashlib.sha256(raw.encode()).hexdigest()[:20]


def _payload(project, issue):
    return {
        "project": {"id": str(project.id), "name": project.name, "identifier": project.identifier},
        "item": {
            "id": str(issue.id),
            "identifier": f"{project.identifier}-{issue.sequence_id}",
            "name": issue.name,
            "description": (issue.description_stripped or "")[:2000],
            "state": issue.state.name if issue.state else "",
            "state_group": issue.state.group if issue.state else "",
            "priority": issue.priority,
            "updated_at": issue.updated_at.isoformat() if issue.updated_at else "",
            "labels": list(issue.labels.values_list("name", flat=True)[:12]),
            "comments": _comments(issue),
        },
    }


def _summary(answer):
    if not isinstance(answer, dict):
        raise Invalid()
    value = answer.get("summary")
    if not isinstance(value, str) or not value.strip() or "\x00" in value or len(value) > SUMMARY:
        raise Invalid()
    return " ".join(value.split())


def _private(project_id):
    for part in (os.environ.get("TEAM_PRIVATE_PROJECTS") or "").split(","):
        part = part.strip()
        if not part:
            continue
        try:
            if UUID(part) == UUID(str(project_id)):
                return True
        except ValueError:
            continue
    return False
