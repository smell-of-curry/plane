# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Proactive Theo reviews of linked open PRs outside registered reviewer workflows."""

from uuid import UUID

from django.db import transaction

from plane.db.models import Issue, IssueLink, ModuleIssue, Project
from plane.db.models.module import ModuleStatus
from plane.db.models.state import StateGroup
from plane.teamflow.models import FlowStep
from plane.teamqa.access import scoped_reviews
from plane.teamqa.connectors import SHA, Unavailable, links_for, project_settings
from plane.teamqa.models import Review

from . import agents, inference, repository
from .access import projects, refresh
from .inference import Invalid
from .models import Job, Update

KIND = "linked_review"
CLOSED = {StateGroup.COMPLETED.value, StateGroup.CANCELLED.value, StateGroup.TRIAGE.value}
STOPPED = {"paused", "cancelled"}
READS = 4


def sweep(project, reviewer):
    """Queue at most one new linked_review job. Rotate past the last queued PR."""
    project = _project(project)
    if not project or not _ready(project, reviewer):
        return None
    if Job.objects.filter(agent=reviewer, project=project, kind=KIND, status__in=("pending", "running")).exists():
        return None
    rows = _rotate(_candidates(project), reviewer, project)
    # Rotate even when all PRs on this page are closed, unchanged or unavailable.
    if len(rows) > READS:
        from django.utils.timezone import now
        offset = (int(now().timestamp()) // 600 * READS) % len(rows)
        rows = rows[offset:] + rows[:offset]
    reads = 0
    for row in rows:
        if reads >= READS:
            break
        reads += 1
        data = _read(project.id, row, lambda: _ready(project, reviewer))
        if not data:
            continue
        key = _key(project.id, row["repo"], row["number"], data["ref"])
        if _seen(project, reviewer, row, data["ref"], key):
            continue
        return agents.submit(
            reviewer,
            key,
            KIND,
            project.id,
            row["issue_id"],
            {"repo": row["repo"], "number": row["number"], "head": data["ref"]},
        )
    return None


def allowed(job):
    """Local authorization for a linked_review job. Lead calls this from agents.allowed."""
    if not job or job.kind != KIND or not job.project_id or not job.issue_id:
        return False
    agent = job.agent
    if not agent or agent.role != "reviewer" or "review" not in (agent.permissions or []):
        return False
    if not agents.enabled():
        return False
    if not agents.eligible(agent.profile.workspace_id, job.project_id).filter(pk=agent.pk).exists():
        return False
    if not agent.projects.filter(pk=job.project_id).exists():
        return False
    ctx = job.context if isinstance(job.context, dict) else {}
    repo, number, head = ctx.get("repo"), ctx.get("number"), ctx.get("head")
    if not isinstance(repo, str) or not isinstance(number, int) or not SHA.fullmatch(str(head or "")):
        return False
    project = _project(job.project_id)
    if not project or not project_settings(project.id):
        return False
    issue = _issue(project, job.issue_id)
    if not issue or not _card_active(project, issue):
        return False
    if _registered(project, issue):
        return False
    return _linked(project, issue, repo, number)


def perform(job):
    """One-shot review. Posts a Plane Update only when the PR head is still current."""
    if not allowed(job):
        from .runtime import Stale

        raise Stale()
    ctx = job.context
    first = repository.read_repository(
        job.project_id, {"repo": ctx["repo"], "pr": ctx["number"]}, lambda: allowed(job)
    )
    if first.get("state") != "open" or first.get("ref") != ctx["head"]:
        return True, {"outcome": "stale", "head": first.get("ref")}
    issue = Issue.issue_objects.select_related("project", "state").get(pk=job.issue_id)
    data = {
        "kind": KIND,
        "issue": {
            "id": str(issue.id),
            "identifier": f"{issue.project.identifier}-{issue.sequence_id}",
            "name": issue.name,
        },
        "pr": first,
        "limitations": _limits(first),
    }
    files = first.get("files") or []
    if len(inference.compact(data).encode()) > 84000:
        data["limitations"].append("Large diff. Only the first visible files are included.")
        while len(files) > 1 and len(inference.compact(data).encode()) > 84000:
            files.pop()
    answer = inference.decide(job, data, 0) if any(row.get("patch") for row in files) else {
        "summary": "No in-scope patch was available. This revision still needs a human review."
    }
    summary = answer.get("summary") if isinstance(answer, dict) else None
    if not isinstance(summary, str) or not summary.strip() or "\x00" in summary or len(summary) > 2000 or repository._secretish(summary):
        raise Invalid()
    if not allowed(job):
        from .runtime import Stale

        raise Stale()
    latest = repository.read_repository(
        job.project_id, {"repo": ctx["repo"], "pr": ctx["number"], "head_only": True}, lambda: allowed(job)
    )
    if latest.get("state") != "open" or latest.get("ref") != ctx["head"]:
        return True, {"outcome": "stale", "head": latest.get("ref")}
    marker = _marker(ctx["repo"], ctx["number"], ctx["head"])
    text = f"{marker}\n{summary.strip()}"[:4000]
    with transaction.atomic():
        if not Job.objects.select_for_update().filter(pk=job.pk, status="running", attempts=job.attempts).exists() or not allowed(job):
            from .runtime import Stale

            raise Stale()
        posted = Update.objects.filter(
            project_id=job.project_id,
            author_id=job.agent.profile.user_id,
            item_id=job.issue_id,
            kind="review",
            text__startswith=marker,
        ).first()
        if not posted:
            posted = Update.objects.create(
                project_id=job.project_id,
                author_id=job.agent.profile.user_id,
                item_id=job.issue_id,
                kind="review",
                text=text,
            )
            refresh(
                job.agent.profile.workspace_id,
                projects(job.agent.profile.workspace_id)
                .filter(project_id=job.project_id)
                .values_list("member_id", flat=True),
            )
    return True, {"outcome": "review", "update": str(posted.id), "head": ctx["head"]}


def _project(project):
    pk = getattr(project, "pk", project)
    try:
        pk = UUID(str(pk))
    except (TypeError, ValueError, AttributeError):
        return None
    return (
        Project.objects.select_related("workspace")
        .filter(pk=pk, deleted_at=None, archived_at=None, workspace__deleted_at=None)
        .first()
    )


def _ready(project, reviewer):
    if not reviewer or reviewer.role != "reviewer" or "review" not in (reviewer.permissions or []):
        return False
    if not project_settings(project.id) or not agents.enabled():
        return False
    return agents.eligible(project.workspace_id, project.id).filter(pk=reviewer.pk, role="reviewer").exists()


def _issue(project, issue_id):
    return (
        Issue.issue_objects.filter(
            pk=issue_id,
            project_id=project.id,
            workspace_id=project.workspace_id,
            deleted_at=None,
            archived_at=None,
            is_draft=False,
        )
        .exclude(state__group__in=CLOSED)
        .select_related("state", "project")
        .first()
    )


def _card_active(project, issue):
    review = scoped_reviews().filter(pk=issue.pk, project_id=project.id).first()
    if review and review.paused:
        return False
    if Review.objects.filter(issue_id=issue.pk, paused=True).exists():
        return False
    step = FlowStep.objects.filter(issue_id=issue.pk).first()
    if step and step.status in STOPPED:
        return False
    modules = ModuleIssue.objects.filter(
        issue=issue,
        project_id=project.id,
        workspace_id=project.workspace_id,
        module__deleted_at=None,
        deleted_at=None,
    )
    if not modules.exists():
        return True
    if modules.filter(module__status=ModuleStatus.PAUSED).exists():
        return False
    return modules.filter(
        module__status=ModuleStatus.IN_PROGRESS, module__archived_at=None, module__deleted_at=None
    ).exists()


def _registered(project, issue):
    modules = ModuleIssue.objects.filter(
        issue=issue, project_id=project.id, workspace_id=project.workspace_id, deleted_at=None
    ).values("module_id")
    return (
        FlowStep.objects.filter(module_id__in=modules, role="reviewer")
        .exclude(status="cancelled")
        .exists()
    )


def _linked(project, issue, repo, number):
    config = project_settings(project.id)
    if repo not in (config.get("repositories") or {}):
        return False
    urls = IssueLink.objects.filter(
        issue=issue, project_id=project.id, workspace_id=project.workspace_id
    ).values_list("url", flat=True)
    try:
        return (repo, number) in links_for(config, list(urls))
    except Unavailable:
        return False


def _candidates(project):
    config = project_settings(project.id)
    issues = (
        Issue.issue_objects.filter(
            project_id=project.id,
            workspace_id=project.workspace_id,
            deleted_at=None,
            archived_at=None,
            is_draft=False,
            project__deleted_at=None,
            id__in=IssueLink.objects.filter(project=project, url__contains="/pulls/").values("issue_id"),
        )
        .exclude(state__group__in=CLOSED)
        .order_by("sequence_id")
    )
    rows, seen = [], set()
    for issue in issues:
        if not _card_active(project, issue) or _registered(project, issue):
            continue
        urls = list(
            IssueLink.objects.filter(
                issue_id=issue.id, project_id=project.id, workspace_id=project.workspace_id
            ).values_list("url", flat=True)
        )
        try:
            refs = links_for(config, urls)
        except Unavailable:
            return []
        for repo, number in refs:
            key = (repo, number)
            if key in seen:
                continue
            seen.add(key)
            rows.append({"issue_id": issue.id, "repo": repo, "number": number})
    return rows


def _rotate(rows, reviewer, project):
    if not rows:
        return []
    last = (
        Job.objects.filter(agent=reviewer, project=project, kind=KIND)
        .order_by("-created_at")
        .values_list("issue_id", "key")
        .first()
    )
    if not last:
        return rows
    mark = _mark(*last)
    keys = [(str(row["issue_id"]), row["repo"], row["number"]) for row in rows]
    if not mark or mark not in keys:
        return rows
    index = keys.index(mark) + 1
    return rows[index:] + rows[:index]


def _mark(issue_id, key):
    parts = str(key or "").split(":")
    if len(parts) != 5 or parts[0] != "linked_review":
        return None
    try:
        return (str(issue_id), parts[2], int(parts[3]))
    except (TypeError, ValueError):
        return None


def _read(project_id, row, authorize):
    try:
        data = repository.read_repository(project_id, {"repo": row["repo"], "pr": row["number"], "head_only": True}, authorize)
    except repository.RepositoryError:
        return None
    if not isinstance(data, dict) or data.get("state") != "open" or not SHA.fullmatch(str(data.get("ref") or "")):
        return None
    return data


def _key(project_id, repo, number, head):
    return f"linked_review:{project_id}:{repo}:{number}:{head}"


def _marker(repo, number, head):
    return f"{repo.upper()} #{number} · {head[:12]}"


def _seen(project, reviewer, row, head, key):
    if Job.objects.filter(key=key).exists():
        return True
    return Update.objects.filter(
        project_id=project.id,
        author_id=reviewer.profile.user_id,
        item_id=row["issue_id"],
        kind="review",
        text__startswith=_marker(row["repo"], row["number"], head),
    ).exists()


def _limits(data):
    notes = []
    files = data.get("files") if isinstance(data.get("files"), list) else []
    if data.get("draft"):
        notes.append("This pull request is still a draft.")
    if not files:
        notes.append("No in-scope file patches were available.")
    if any(item.get("truncated") for item in files if isinstance(item, dict)):
        notes.append("One or more patches were missing or truncated.")
    return notes
