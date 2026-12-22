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

from .access import item
from .models import Job

PRIORITY = {
    state: rank
    for rank, state in enumerate(
        ("running", "waiting", "failed", "queued", "recovering", "held", "delivered", "assigned", "paused", "manual")
    )
}


def shared_work(workspace_id, scopes):
    """Map agent user IDs to visible items. Scopes come from the directory or the DM membership intersection."""
    if not scopes:
        return {}
    project_ids = set().union(*scopes.values())
    opened = Issue.issue_objects.filter(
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
    tasks = defaultdict(dict)

    def add(user_id, pid, issue_id, status):
        if pid in scopes.get(user_id, ()):
            tasks[user_id][issue_id] = status

    for user, project, issue in IssueAssignee.objects.filter(
        workspace_id=workspace_id,
        project_id=F("issue__project_id"),
        issue_id__in=opened.values("pk"),
        assignee_id__in=scopes.keys(),
        deleted_at=None,
    ).values_list("assignee_id", "project_id", "issue_id"):
        add(user, project, issue, "assigned")
    for user, project, issue, status, module_status in (
        FlowStep.objects.filter(
            agent_id__in=scopes.keys(),
            module__workspace_id=workspace_id,
            module__project_id=F("issue__project_id"),
            module__deleted_at=None,
            module__archived_at=None,
            issue_id__in=opened.values("pk"),
        )
        .exclude(status="cancelled")
        .values_list("agent_id", "issue__project_id", "issue_id", "status", "module__status")
    ):
        if module_status != ModuleStatus.IN_PROGRESS:
            status = "paused"
        if status == "idle":
            continue
        add(user, project, issue, status if status in PRIORITY else "assigned")
    current = now()
    for user, project, issue, status, due in (
        Job.objects.filter(
            agent__profile__workspace_id=workspace_id,
            agent__profile__user_id__in=scopes.keys(),
            kind__in=["work", "qa"],
            message_id=None,
            project_id=F("issue__project_id"),
            issue_id__in=opened.values("pk"),
            status__in=["pending", "running"],
        )
        .order_by("updated_at")
        .values_list("agent__profile__user_id", "project_id", "issue_id", "status", "due")
    ):
        if status == "running" and due < current - timedelta(seconds=30):
            status = "recovering"
        add(user, project, issue, "queued" if status == "pending" else status)
    if not tasks:
        return {}
    requested = {key for visible in tasks.values() for key in visible}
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
    items = {
        issue.id: {
            **item(issue, module_name=names.get(issue.id, "")),
            "project": issue.project.name,
            "updated_at": issue.updated_at,
        }
        for issue in opened.filter(pk__in=requested)
        .select_related("project", "state")
        .only("name", "sequence_id", "project__name", "project__identifier", "state__name", "updated_at")
        .order_by("-updated_at")
    }
    result = {}
    for user, assigned in tasks.items():
        keys = (key for key in items if key in assigned)
        ordered = sorted(keys, key=lambda key: PRIORITY[assigned[key]])
        result[user] = [{**items[key], "status": assigned[key]} for key in ordered[:12]]
    # Recent work/QA executions are batched across the directory and restricted
    # to each agent's project intersection with the viewer. Never return context
    # or result payloads, which can contain prompts and private conversation data.
    visible = Q()
    for user_id, project_ids in scopes.items():
        if project_ids:
            visible |= Q(agent__profile__user_id=user_id, project_id__in=project_ids)
    recent = defaultdict(list)
    for row in (
        Job.objects.filter(
            visible,
            agent__profile__workspace_id=workspace_id,
            kind__in=["work", "qa"],
            message_id=None,
            issue_id__in=opened.values("pk"),
            status__in=["pending", "running", "completed", "failed", "cancelled"],
        )
        .select_related("agent__profile", "issue", "issue__project", "issue__state")
        .only("agent__profile__user_id", "status", "updated_at", "issue__name", "issue__sequence_id", "issue__project_id", "issue__project__name", "issue__project__identifier", "issue__state__name")
        .order_by("agent__profile__user_id", "-updated_at", "-id")[:300]
    ):
        user_id = row.agent.profile.user_id
        if row.issue.project_id not in scopes.get(user_id, ()) or len(recent[user_id]) >= 3:
            continue
        recent[user_id].append({
            "identifier": f"{row.issue.project.identifier}-{row.issue.sequence_id}",
            "name": row.issue.name,
            "project": row.issue.project.name,
            "state": row.issue.state.name if row.issue.state else "",
            "status": row.status,
            "updated_at": row.updated_at,
        })
    for user_id in scopes:
        result.setdefault(user_id, [])
        result[user_id] = {"work": result[user_id], "runs": recent.get(user_id, [])}
    return result


def add_directory_work(workspace_id, directory):
    scopes = {UUID(row["id"]): {UUID(pid) for pid in row["projects"]} for row in directory if row["automated"]}
    work = shared_work(workspace_id, scopes)
    for row in directory:
        if row["automated"]:
            summary = work.get(UUID(row["id"]), {"work": [], "runs": []})
            row["work"] = summary["work"]
            row["runs"] = summary["runs"]
