# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Current, shared project work. Private conversations and model context never enter this summary."""

from collections import defaultdict
from datetime import timedelta
from uuid import UUID

from django.db.models import F, Q
from django.utils.timezone import now

from plane.db.models import Issue, IssueAssignee, ModuleIssue
from plane.db.models.module import ModuleStatus
from plane.teamflow.models import FlowStep
from plane.teamqa.access import scoped_reviews
from plane.teamqa.models import Build, Check

from .access import item
from .models import Agent, Job, Request

PRIORITY = {
    state: rank
    for rank, state in enumerate(
        ("running", "waiting", "failed", "queued", "recovering", "held", "delivered", "paused", "manual", "assigned")
    )
}
OPEN_CHECKS = {
    Check.Status.UNTESTED,
    Check.Status.CLAIMED,
    Check.Status.FAILED,
    Check.Status.BLOCKED,
    Check.Status.RETEST,
}
RUN_STATUSES = ("pending", "running", "completed", "failed", "cancelled")
LIVE_JOBS = ("pending", "running")


def _opened(workspace_id, project_ids):
    return Issue.issue_objects.filter(
        workspace_id=workspace_id,
        project_id__in=project_ids,
        project__workspace_id=workspace_id,
        project__archived_at=None,
        project__deleted_at=None,
        deleted_at=None,
        archived_at=None,
        is_draft=False,
        state__deleted_at=None,
    ).exclude(state__group__in=["completed", "cancelled", "triage"])


def _add(tasks, scopes, user_id, pid, issue_id, status):
    if pid not in scopes.get(user_id, ()) or status not in PRIORITY:
        return
    current = tasks[user_id].get(issue_id)
    if current is None or PRIORITY[status] < PRIORITY[current]:
        tasks[user_id][issue_id] = status


def _job_status(status, due, current):
    if status == "running" and due < current - timedelta(seconds=30):
        return "recovering"
    return "queued" if status == "pending" else status


def _cards(opened, workspace_id, requested):
    names = dict(
        ModuleIssue.objects.filter(
            issue_id__in=requested,
            module__workspace_id=workspace_id,
            module__project_id=F("issue__project_id"),
            module__deleted_at=None,
            module__archived_at=None,
            deleted_at=None,
        )
        .order_by("created_at")
        .values_list("issue_id", "module__name")
    )
    return {
        issue.id: {
            **item(issue, module_name=names.get(issue.id, "")),
            "project": issue.project.name,
            "updated_at": issue.updated_at.isoformat(),
        }
        for issue in opened.filter(pk__in=requested)
        .select_related("project", "state")
        .only("name", "sequence_id", "project__name", "project__identifier", "state__name", "updated_at")
        .order_by("-updated_at")
    }


def _agents(workspace_id, scopes):
    return {
        agent.profile.user_id: agent
        for agent in Agent.objects.filter(
            profile__workspace_id=workspace_id,
            profile__user_id__in=scopes.keys(),
            profile__user__is_bot=True,
        ).prefetch_related("projects")
    }


def _qa_agents(agents, scopes):
    return {
        user_id: agent
        for user_id, agent in agents.items()
        if (
            agent.role == "qa"
            and isinstance(agent.permissions, list)
            and "qa" in agent.permissions
            and scopes.get(user_id)
        )
    }


def _live_qa_jobs(workspace_id, user_ids, opened, current):
    jobs = {}
    for user, issue, status, due, updated in (
        Job.objects.filter(
            agent__profile__workspace_id=workspace_id,
            agent__profile__user_id__in=user_ids,
            kind="qa",
            message_id=None,
            project_id=F("issue__project_id"),
            project__workspace_id=workspace_id,
            issue__workspace_id=workspace_id,
            issue_id__in=opened.values("pk"),
            status__in=LIVE_JOBS,
        )
        .order_by("updated_at")
        .values_list("agent__profile__user_id", "issue_id", "status", "due", "updated_at")
    ):
        jobs[user, issue] = (_job_status(status, due, current), updated)
    return jobs


def _qa_rows(workspace_id, scopes, opened, current):
    agents = _qa_agents(_agents(workspace_id, scopes), scopes)
    if not agents:
        return {}
    project_ids = set().union(*(scopes[user_id] for user_id in agents))
    reviews = list(
        scoped_reviews()
        .filter(
            workspace_id=workspace_id,
            project_id__in=project_ids,
            project__workspace_id=workspace_id,
            issue_id__in=opened.values("pk"),
            issue__project_id=F("project_id"),
        )
        .select_related("issue", "issue__project", "issue__state")
    )
    if not reviews:
        return {}
    builds = {
        build.review_id: build
        for build in Build.objects.filter(
            review_id__in=[review.pk for review in reviews],
            superseded_at=None,
        ).only("id", "review_id", "approved_at", "prepared_at", "questions", "updated_at")
    }
    open_checks = defaultdict(set)
    blocked = set()
    if builds:
        for build_id, status in Check.objects.filter(
            build_id__in=[build.id for build in builds.values()],
            revised_at=None,
            status__in=OPEN_CHECKS,
        ).values_list("build_id", "status"):
            open_checks[build_id].add(status)
            if status == Check.Status.BLOCKED:
                blocked.add(build_id)
    jobs = _live_qa_jobs(workspace_id, agents.keys(), opened, current)
    rows = defaultdict(list)
    for user_id, agent in agents.items():
        allowed = scopes.get(user_id, ())
        configured = {project.id for project in agent.projects.all()}
        for review in reviews:
            if review.project_id not in allowed or review.project_id not in configured:
                continue
            build = builds.get(review.pk)
            job = jobs.get((user_id, review.issue_id))
            if build and build.approved_at:
                continue
            if review.paused or agent.paused:
                status = "paused"
            elif job:
                status = job[0]
            elif build is None:
                status = "waiting"
            elif not build.prepared_at:
                status = "queued"
            elif build.questions:
                status = "waiting"
            elif build.id in blocked:
                status = "held"
            elif open_checks.get(build.id):
                status = "waiting"
            else:
                status = "delivered"
            stamp = (
                (job[1] if job else None)
                or (build.updated_at if build else None)
                or review.checked_at
                or review.created_at
            )
            rows[user_id].append(
                {
                    "issue_id": review.issue_id,
                    "project_id": review.project_id,
                    "identifier": f"{review.project.identifier}-{review.issue.sequence_id}",
                    "updated_at": stamp,
                    "status": status,
                }
            )
        rows[user_id].sort(key=lambda row: (PRIORITY[row["status"]], row["identifier"]))
        rows[user_id] = rows[user_id][:12]
    return rows


def _question_rows(workspace_id, scopes, opened):
    project_ids = set().union(*scopes.values()) if scopes else set()
    if not project_ids:
        return {}
    latest = {}
    for user, project, issue, created, identifier, sequence in (
        Request.objects.filter(
            resolved_at=None,
            message__deleted=False,
            message__author_id__in=scopes.keys(),
            message__room__workspace_id=workspace_id,
            message__room__project_id__in=project_ids,
            message__room__project__workspace_id=workspace_id,
            issue_id__in=opened.values("pk"),
            issue__workspace_id=workspace_id,
            issue__project_id=F("message__room__project_id"),
        )
        .order_by("created_at")
        .values_list(
            "message__author_id",
            "issue__project_id",
            "issue_id",
            "created_at",
            "issue__project__identifier",
            "issue__sequence_id",
        )
    ):
        if project not in scopes.get(user, ()):
            continue
        latest[user, issue] = {
            "issue_id": issue,
            "project_id": project,
            "identifier": f"{identifier}-{sequence}",
            "updated_at": created,
            "status": "waiting",
        }
    rows = defaultdict(list)
    for (user, _), row in latest.items():
        rows[user].append(row)
    for user_id in rows:
        rows[user_id].sort(key=lambda row: row["identifier"])
        rows[user_id] = rows[user_id][:12]
    return rows


def _short(rows):
    return [{"identifier": row["identifier"], "updated_at": row["updated_at"], "status": row["status"]} for row in rows]


def shared_work(workspace_id, scopes, *, activity=None):
    """Map agent user IDs to visible items. Scopes come from the directory or the DM membership intersection."""
    if not scopes:
        return {}
    project_ids = set().union(*scopes.values())
    opened = _opened(workspace_id, project_ids)
    tasks = defaultdict(dict)

    for user, project, issue in IssueAssignee.objects.filter(
        workspace_id=workspace_id,
        project_id=F("issue__project_id"),
        issue_id__in=opened.values("pk"),
        assignee_id__in=scopes.keys(),
        deleted_at=None,
    ).values_list("assignee_id", "project_id", "issue_id"):
        _add(tasks, scopes, user, project, issue, "assigned")
    for user, project, issue, status, module_status in (
        FlowStep.objects.filter(
            agent_id__in=scopes.keys(),
            module__workspace_id=workspace_id,
            module__project_id=F("issue__project_id"),
            module__project__workspace_id=workspace_id,
            module__deleted_at=None,
            module__archived_at=None,
            issue__workspace_id=workspace_id,
            issue_id__in=opened.values("pk"),
        )
        .exclude(status="cancelled")
        .values_list("agent_id", "issue__project_id", "issue_id", "status", "module__status")
    ):
        if module_status == ModuleStatus.PAUSED:
            status = "paused"
        elif module_status != ModuleStatus.IN_PROGRESS:
            continue
        if status == "idle":
            continue
        _add(tasks, scopes, user, project, issue, status if status in PRIORITY else "assigned")
    current = now()
    for user, project, issue, status, due in (
        Job.objects.filter(
            agent__profile__workspace_id=workspace_id,
            agent__profile__user_id__in=scopes.keys(),
            kind__in=["work", "qa"],
            message_id=None,
            project_id=F("issue__project_id"),
            project__workspace_id=workspace_id,
            issue__workspace_id=workspace_id,
            issue_id__in=opened.values("pk"),
            status__in=LIVE_JOBS,
        )
        .order_by("updated_at")
        .values_list("agent__profile__user_id", "project_id", "issue_id", "status", "due")
    ):
        _add(tasks, scopes, user, project, issue, _job_status(status, due, current))
    qa = _qa_rows(workspace_id, scopes, opened, current)
    questions = _question_rows(workspace_id, scopes, opened)
    if activity is not None:
        activity.update(qa=qa, questions=questions)
    for user_id, rows in qa.items():
        for row in rows:
            _add(tasks, scopes, user_id, row["project_id"], row["issue_id"], row["status"])
    for user_id, rows in questions.items():
        for row in rows:
            _add(tasks, scopes, user_id, row["project_id"], row["issue_id"], row["status"])
    if not tasks:
        return {}
    requested = {key for visible in tasks.values() for key in visible}
    items = _cards(opened, workspace_id, requested)
    result = {}
    for user, assigned in tasks.items():
        keys = (key for key in items if key in assigned)
        ordered = sorted(keys, key=lambda key: PRIORITY[assigned[key]])
        result[user] = [{**items[key], "status": assigned[key]} for key in ordered[:12]]
    return result


def shared_runs(workspace_id, scopes):
    """Recent work/QA executions. Never return context, results, or reply jobs."""
    if not scopes:
        return {}
    project_ids = set().union(*scopes.values())
    opened = _opened(workspace_id, project_ids)
    visible = Q()
    for user_id, allowed in scopes.items():
        if allowed:
            visible |= Q(agent__profile__user_id=user_id, project_id__in=allowed)
    recent = defaultdict(list)
    if not visible:
        return {}
    for row in (
        Job.objects.filter(
            visible,
            agent__profile__workspace_id=workspace_id,
            kind__in=["work", "qa"],
            message_id=None,
            project_id=F("issue__project_id"),
            project__workspace_id=workspace_id,
            issue__workspace_id=workspace_id,
            issue_id__in=opened.values("pk"),
            status__in=RUN_STATUSES,
        )
        .select_related("agent__profile", "issue", "issue__project", "issue__state")
        .only(
            "agent__profile__user_id",
            "status",
            "updated_at",
            "issue__name",
            "issue__sequence_id",
            "issue__project_id",
            "issue__project__name",
            "issue__project__identifier",
            "issue__state__name",
        )
        .order_by("agent__profile__user_id", "-updated_at", "-id")
    ):
        user_id = row.agent.profile.user_id
        if row.issue.project_id not in scopes.get(user_id, ()) or len(recent[user_id]) >= 3:
            continue
        recent[user_id].append(
            {
                "identifier": f"{row.issue.project.identifier}-{row.issue.sequence_id}",
                "name": row.issue.name,
                "project": row.issue.project.name,
                "state": row.issue.state.name if row.issue.state else "",
                "status": row.status,
                "updated_at": row.updated_at,
            }
        )
    return recent


def add_directory_work(workspace_id, directory):
    scopes = {UUID(row["id"]): {UUID(pid) for pid in row["projects"]} for row in directory if row["automated"]}
    activity = {}
    work = shared_work(workspace_id, scopes, activity=activity)
    runs = shared_runs(workspace_id, scopes)
    qa = activity.get("qa", {})
    questions = activity.get("questions", {})
    for row in directory:
        if row["automated"]:
            user_id = UUID(row["id"])
            row["work"] = work.get(user_id, [])
            row["runs"] = runs.get(user_id, [])
            row["qa"] = _short(qa.get(user_id, []))
            row["questions"] = _short(questions.get(user_id, []))
