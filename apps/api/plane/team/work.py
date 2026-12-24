# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Current, shared project work. Unrelated private chat and model context never enter this summary.

Waits name the people and the kind of request, as the work item already does. Project discussions stay
readable to everyone who can open the project. A workspace admin who can open the project also sees the
private work request's own text. Other viewers see a published handoff or flow note, never the room.
"""

from collections import defaultdict
from datetime import timedelta
from uuid import UUID

from django.db.models import Case, F, OuterRef, Prefetch, Q, Subquery, TextField, Value, When, Window
from django.db.models.functions import RowNumber
from django.utils.timezone import now

from plane.db.models import Issue, IssueActivity, IssueAssignee, IssueRelation, ModuleIssue, Project
from plane.db.models.module import ModuleStatus
from plane.db.models.project import ROLE
from plane.teamflow.models import FlowStep
from plane.teamqa.access import scoped_reviews
from plane.teamqa.models import Build, Check, Record

from .access import active, item
from .agents import enabled
from .feed import FEED_DAYS, MEANINGFUL
from .models import Agent, Job, Request, Update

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
ACTIVE = {"running", "queued", "recovering", "waiting", "held", "failed"}
WORK_GRANTS = {"work", "review", "qa", "coordinate"}
PUBLIC_ROOMS = ("project", "issue")
TASK_LIMIT = 12
WAIT_LIMIT = 8
SUMMARY_LIMIT = 240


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
            "state_group": issue.state.group if issue.state else None,
            "start_date": issue.start_date.isoformat() if issue.start_date else None,
            "target_date": issue.target_date.isoformat() if issue.target_date else None,
        }
        for issue in opened.filter(pk__in=requested)
        .select_related("project", "state")
        .only(
            "id",
            "name",
            "sequence_id",
            "project_id",
            "project__id",
            "project__name",
            "project__identifier",
            "state_id",
            "state__id",
            "state__name",
            "state__group",
            "start_date",
            "target_date",
            "updated_at",
        )
        .order_by("-updated_at")
    }


def _agents(workspace_id, scopes):
    return {
        agent.profile.user_id: agent
        for agent in Agent.objects.filter(
            profile__workspace_id=workspace_id,
            profile__user_id__in=scopes.keys(),
            profile__user__is_bot=True,
        )
        .select_related("profile")
        .only("id", "profile__user_id", "permissions", "role", "paused")
        .prefetch_related(Prefetch("projects", queryset=Project.objects.only("id")))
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


def _qa_rows(workspace_id, scopes, opened, jobs):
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
        .values(
            "pk",
            "project_id",
            "issue_id",
            "paused",
            "checked_at",
            "created_at",
            "project__identifier",
            "issue__sequence_id",
        )
    )
    if not reviews:
        return {}
    builds = {
        build.review_id: build
        for build in Build.objects.filter(
            review_id__in=[review["pk"] for review in reviews],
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
    by_project = defaultdict(list)
    for review in reviews:
        by_project[review["project_id"]].append(review)
    rows = defaultdict(list)
    for user_id, agent in agents.items():
        allowed = scopes.get(user_id, ())
        configured = {project.id for project in agent.projects.all()}
        for project_id in configured:
            if project_id not in allowed:
                continue
            for review in by_project.get(project_id, ()):
                build = builds.get(review["pk"])
                job = jobs.get((user_id, review["issue_id"]))
                if build and build.approved_at:
                    continue
                wait = None
                if review["paused"] or agent.paused:
                    status = "paused"
                elif job:
                    status = job[0]
                elif build is None:
                    status, wait = "waiting", "qa_build"
                elif not build.prepared_at:
                    status = "queued"
                elif build.questions:
                    status, wait = "waiting", "qa_answer"
                elif build.id in blocked:
                    status, wait = "held", "qa_blocked"
                elif open_checks.get(build.id):
                    status = "waiting"
                    # A failed check needs a corrected build. No tester can move it forward.
                    wait = "qa_fix" if open_checks[build.id] == {Check.Status.FAILED} else "qa_checks"
                else:
                    status = "delivered"
                stamp = (
                    (job[1] if job else None)
                    or (build.updated_at if build else None)
                    or review["checked_at"]
                    or review["created_at"]
                )
                rows[user_id].append(
                    {
                        "issue_id": review["issue_id"],
                        "project_id": review["project_id"],
                        "identifier": f"{review['project__identifier']}-{review['issue__sequence_id']}",
                        "updated_at": stamp,
                        "status": status,
                        "wait": wait,
                    }
                )
        rows[user_id].sort(key=lambda row: (PRIORITY[row["status"]], row["identifier"]))
        rows[user_id] = rows[user_id][:12]
    return rows


def _admin_viewer(workspace_id, viewer_id):
    """Workspace admins who are not bots. Project access is already applied to directory scopes."""
    if not viewer_id:
        return False
    return active(workspace_id).filter(member_id=viewer_id, role=ROLE.ADMIN.value, member__is_bot=False).exists()


def _open_requests(workspace_id, scopes, opened):
    """Unanswered requests from project discussions and project-pinned work messages.

    Personal DMs and private groups are excluded. Only the request message is loaded, never later chat.
    """
    project_ids = set().union(*scopes.values()) if scopes else set()
    if not project_ids:
        return []
    public = Q(message__room__kind__in=PUBLIC_ROOMS)
    rows = (
        Request.objects.filter(
            resolved_at=None,
            message__deleted=False,
            message__author_id__in=scopes.keys(),
            message__room__workspace_id=workspace_id,
            message__room__project_id__in=project_ids,
            message__room__project__workspace_id=workspace_id,
        )
        .filter(public | Q(message__room__kind="direct", message__room__purpose="work"))
        # A discussion on a draft, archived or triage item is hidden, whatever the request points at.
        .filter(Q(message__room__issue_id=None) | Q(message__room__issue_id__in=opened.values("pk")))
        .filter(
            Q(
                issue_id__in=opened.values("pk"),
                issue__workspace_id=workspace_id,
                issue__project_id=F("message__room__project_id"),
            )
            | Q(message__room__kind="project", issue_id=None)
        )
        .annotate(
            question=F("message__text"),
            author=F("message__author_id"),
            room=F("message__room_id"),
            room_kind=F("message__room__kind"),
            project=F("message__room__project_id"),
            project_name=F("message__room__project__name"),
            project_code=F("message__room__project__identifier"),
            sequence=F("issue__sequence_id"),
        )
        .order_by("created_at")
        .values(
            "id",
            "kind",
            "recipient_id",
            "created_at",
            "issue_id",
            "message_id",
            "question",
            "author",
            "room",
            "room_kind",
            "project",
            "project_name",
            "project_code",
            "sequence",
        )
    )
    return [row for row in rows if row["project"] in scopes.get(row["author"], ())]


def _question_rows(requests):
    latest = {}
    for row in requests:
        if not row["issue_id"]:
            continue
        latest[row["author"], row["issue_id"]] = {
            "issue_id": row["issue_id"],
            "project_id": row["project"],
            "identifier": f"{row['project_code']}-{row['sequence']}",
            "updated_at": row["created_at"],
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


def shared_work(workspace_id, scopes, *, activity=None, staff=frozenset(), opened=None):
    """Map user IDs to visible items. Scopes come from the directory or the DM membership intersection.

    An open question alone makes an item an agent's work. Staff also need an assignment.
    """
    if not scopes:
        return {}
    project_ids = set().union(*scopes.values())
    if opened is None:
        opened = _opened(workspace_id, project_ids)
    tasks = defaultdict(dict)
    summaries = {}

    for user, project, issue in IssueAssignee.objects.filter(
        workspace_id=workspace_id,
        project_id=F("issue__project_id"),
        issue_id__in=opened.values("pk"),
        assignee_id__in=scopes.keys(),
        deleted_at=None,
    ).values_list("assignee_id", "project_id", "issue_id"):
        _add(tasks, scopes, user, project, issue, "assigned")
    for user, project, issue, status, module_status, summary in (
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
        .annotate(
            wait_summary=Case(
                When(status="waiting", module__status=ModuleStatus.IN_PROGRESS, then=F("summary")),
                default=Value(""),
                output_field=TextField(),
            )
        )
        .values_list("agent_id", "issue__project_id", "issue_id", "status", "module__status", "wait_summary")
    ):
        if module_status == ModuleStatus.PAUSED:
            status = "paused"
        elif module_status != ModuleStatus.IN_PROGRESS:
            continue
        if status == "idle":
            continue
        if status == "waiting" and project in scopes.get(user, ()):
            summaries[user, issue] = summary
        _add(tasks, scopes, user, project, issue, status if status in PRIORITY else "assigned")
    current = now()
    qa_jobs = {}
    for user, project, issue, kind, status, due, updated in (
        Job.objects.filter(
            agent__profile__workspace_id=workspace_id,
            agent__profile__user_id__in=scopes.keys(),
            kind__in=["work", "qa", "linked_review", "preparation"],
            message_id=None,
            project_id=F("issue__project_id"),
            project__workspace_id=workspace_id,
            issue__workspace_id=workspace_id,
            issue_id__in=opened.values("pk"),
            status__in=LIVE_JOBS,
        )
        .order_by("updated_at")
        .values_list("agent__profile__user_id", "project_id", "issue_id", "kind", "status", "due", "updated_at")
    ):
        mapped = _job_status(status, due, current)
        _add(tasks, scopes, user, project, issue, mapped)
        if kind == "qa":
            qa_jobs[user, issue] = (mapped, updated)
    qa = _qa_rows(workspace_id, scopes, opened, qa_jobs)
    requests = _open_requests(workspace_id, scopes, opened)
    # Project-facing handoff notes are explicit, unlike private request messages.
    pending = {(req["author"], req["issue_id"]): req["created_at"] for req in requests}
    if pending:
        notes = (
            Update.objects.filter(
                project_id__in=project_ids,
                item_id__in=[i for _, i in pending if i],
                project_id=F("item__project_id"),
                kind="handoff",
                author_id__in=scopes,
            )
            .order_by("author_id", "item_id", "-created_at")
            .distinct("author_id", "item_id")
            .values_list("author_id", "item_id", "created_at", "text")
        )
        for author, issue, at, text in notes:
            key = (author, issue)
            if key in pending and at >= pending[key]:
                summaries.setdefault(key, text[:SUMMARY_LIMIT])
    questions = _question_rows(requests)
    if activity is not None:
        activity.update(qa=qa, questions=questions, requests=requests, summaries=summaries)
    for user_id, rows in qa.items():
        for row in rows:
            _add(tasks, scopes, user_id, row["project_id"], row["issue_id"], row["status"])
    for user_id, rows in questions.items():
        for row in rows:
            if user_id in staff and row["issue_id"] not in tasks.get(user_id, ()):
                continue
            _add(tasks, scopes, user_id, row["project_id"], row["issue_id"], row["status"])
    if not tasks:
        return {}
    requested = {key for visible in tasks.values() for key in visible}
    # Rank first, so a long personal backlog never loads full cards.
    rank = {
        key: (group != "started", position)
        for position, (key, group) in enumerate(
            opened.filter(pk__in=requested).order_by("-updated_at").values_list("pk", "state__group")
        )
    }
    chosen = {}
    for user, assigned in tasks.items():
        ordered = sorted((PRIORITY[status], rank[key], key) for key, status in assigned.items() if key in rank)
        chosen[user] = [key for _, _, key in ordered[:TASK_LIMIT]]
    items = _cards(opened, workspace_id, {key for keys in chosen.values() for key in keys})
    if activity is not None:
        activity["cards"] = items
    return {
        user: [{**items[key], "status": tasks[user][key]} for key in keys if key in items]
        for user, keys in chosen.items()
    }


def shared_runs(workspace_id, scopes, *, opened=None):
    """Recent work/QA executions. Never return context, results, or reply jobs."""
    if not scopes:
        return {}
    project_ids = set().union(*scopes.values())
    if opened is None:
        opened = _opened(workspace_id, project_ids)
    visible = Q()
    for user_id, allowed in scopes.items():
        if allowed:
            visible |= Q(agent__profile__user_id=user_id, project_id__in=allowed)
    recent = defaultdict(list)
    if not visible:
        return {}
    for user_id, project_id, status, updated_at, name, sequence_id, project_name, identifier, state_name in (
        Job.objects.filter(
            visible,
            agent__profile__workspace_id=workspace_id,
            kind__in=["work", "qa", "linked_review", "preparation"],
            message_id=None,
            project_id=F("issue__project_id"),
            project__workspace_id=workspace_id,
            issue__workspace_id=workspace_id,
            issue_id__in=opened.values("pk"),
            status__in=RUN_STATUSES,
        )
        .annotate(
            run_rank=Window(
                expression=RowNumber(),
                partition_by=[F("agent__profile__user_id")],
                order_by=[F("updated_at").desc(), F("id").desc()],
            )
        )
        .filter(run_rank__lte=3)
        .order_by("agent__profile__user_id", "-updated_at", "-id")
        .values_list(
            "agent__profile__user_id",
            "project_id",
            "status",
            "updated_at",
            "issue__name",
            "issue__sequence_id",
            "issue__project__name",
            "issue__project__identifier",
            "issue__state__name",
        )
    ):
        if project_id not in scopes.get(user_id, ()) or len(recent[user_id]) >= 3:
            continue
        recent[user_id].append(
            {
                "identifier": f"{identifier}-{sequence_id}",
                "name": name,
                "project": project_name,
                "state": state_name or "",
                "status": status,
                "updated_at": updated_at,
            }
        )
    return recent


def _assigned_checks(workspace_id, scopes, opened):
    """Claimed and requested QA checks by tester and review. Check details stay on the review."""
    users = list(scopes)
    latest = Record.objects.filter(test_case=OuterRef("pk")).order_by("-at").values("at")[:1]
    rows = (
        Check.objects.filter(
            revised_at=None,
            build__superseded_at=None,
            build__approved_at=None,
            build__review__paused=False,
            build__review__workspace_id=workspace_id,
            build__review__issue_id__in=opened.values("pk"),
            build__review__project_id=F("build__review__issue__project_id"),
        )
        .filter(
            Q(status=Check.Status.CLAIMED, tester_id__in=users)
            | Q(status__in=[Check.Status.UNTESTED, Check.Status.RETEST], requested_tester_id__in=users)
        )
        .annotate(touched=Subquery(latest))
        .order_by("created_at")
        .values_list(
            "status",
            "tester_id",
            "requested_tester_id",
            "created_at",
            "touched",
            "build__review__issue_id",
            "build__review__project_id",
            "build__questions",
        )
    )
    result = defaultdict(dict)
    for status, tester, requested, created, touched, issue, project, questions in rows:
        claimed = status == Check.Status.CLAIMED
        user = tester if claimed else requested
        if project not in scopes.get(user, ()):
            continue
        stamp = touched or created
        row = result[user].setdefault(
            issue, {"claimed": 0, "requested": 0, "on_hold": bool(questions), "updated_at": stamp}
        )
        row["claimed" if claimed else "requested"] += 1
        row["updated_at"] = max(row["updated_at"], stamp)
    return result


def _blockers(workspace_id, scopes, opened, issue_ids):
    """Unfinished prerequisites the viewer can open, with their current owners."""
    if not issue_ids:
        return {}
    relations = list(
        IssueRelation.objects.filter(
            workspace_id=workspace_id,
            relation_type="blocked_by",
            deleted_at=None,
            issue_id__in=issue_ids,
            related_issue_id__in=opened.values("pk"),
        )
        .order_by("created_at")
        .values_list("id", "issue_id", "related_issue_id", "created_at")
    )
    if not relations:
        return {}
    owners = defaultdict(list)
    for issue, user, project in (
        IssueAssignee.objects.filter(
            issue_id__in={row[2] for row in relations},
            project_id=F("issue__project_id"),
            assignee_id__in=scopes.keys(),
            deleted_at=None,
        )
        .order_by("created_at")
        .values_list("issue_id", "assignee_id", "project_id")
    ):
        if project in scopes[user]:
            owners[issue].append(user)
    result = defaultdict(list)
    for key, issue, target, created in relations:
        result[issue].append({"id": key, "target": target, "since": created, "on": owners[target]})
    return result


def _wait(key, kind, on, since, **details):
    return {
        "id": key,
        "kind": kind,
        "on": [str(user) for user in on],
        "since": since,
        "summary": "",
        "issue_id": None,
        "target_id": None,
        "project": "",
        "qa": False,
        "room_id": None,
        "message_id": None,
        **details,
    }


def _request_waits(scopes, activity):
    reviews = {(user, row["issue_id"]) for user, rows in activity["qa"].items() for row in rows}
    seen = set()
    for row in activity["requests"]:
        user, issue, recipient = row["author"], row["issue_id"], row["recipient_id"]
        public = row["room_kind"] in PUBLIC_ROOMS
        # Directory scopes already drop projects the viewer cannot open.
        note = activity["summaries"].get((user, issue), "")
        text = row["question"] if public or activity.get("admin") else note
        summary = " ".join((text or note or "").split())[:4000 if activity.get("admin") else SUMMARY_LIMIT]
        repeat = (user, issue, recipient, row["kind"], summary)
        if repeat in seen:
            continue
        seen.add(repeat)
        yield (
            user,
            _wait(
                f"request:{row['id']}",
                row["kind"],
                [recipient] if row["project"] in scopes.get(recipient, ()) else [],
                row["created_at"],
                summary=summary,
                issue_id=issue,
                project=row["project_name"],
                qa=(user, issue) in reviews,
                # Only a project discussion can be opened by everyone who sees this row.
                room_id=str(row["room"]) if public else None,
                message_id=row["message_id"] if public else None,
            ),
        )


def _qa_waits(activity, checks):
    asked = {(row["author"], row["issue_id"]) for row in activity["requests"]}
    testers = defaultdict(list)
    for user, rows in checks.items():
        for issue in rows:
            testers[issue].append(user)
    for user, rows in activity["qa"].items():
        for row in rows:
            kind, issue = row["wait"], row["issue_id"]
            if not kind or (kind == "qa_answer" and (user, issue) in asked):
                continue
            on = testers.get(issue, []) if kind == "qa_checks" else []
            yield user, _wait(f"{kind}:{issue}", kind, on, row["updated_at"], issue_id=issue, qa=True)


def _blocker_waits(work, blockers):
    for user, tasks in work.items():
        for task in tasks:
            issue = UUID(task["id"])
            for row in blockers.get(issue, ()):
                yield (
                    user,
                    _wait(
                        f"blocker:{row['id']}",
                        "blocker",
                        row["on"],
                        row["since"],
                        issue_id=issue,
                        target_id=row["target"],
                    ),
                )


def _waits(scopes, work, activity, checks, blockers):
    """Who each person is waiting on, oldest first. The caller replaces issue IDs with visible cards."""
    result = defaultdict(list)
    for source in (_request_waits(scopes, activity), _qa_waits(activity, checks), _blocker_waits(work, blockers)):
        for user, row in source:
            result[user].append(row)
    return {user: sorted(rows, key=lambda row: row["since"])[:WAIT_LIMIT] for user, rows in result.items()}


def _with_cards(waits, checks, cards):
    """Swap internal issue IDs for visible card labels. Drop a row whose item disappeared in between."""
    waiting, assigned = defaultdict(list), defaultdict(list)
    for user, rows in waits.items():
        for row in rows:
            issue, target = row.pop("issue_id"), row.pop("target_id")
            if (issue and issue not in cards) or (target and target not in cards):
                continue
            card = cards.get(issue, {})
            row["identifier"] = card.get("identifier")
            row["name"] = card.get("name", "")
            row["project"] = card.get("project") or row["project"]
            row["target"] = {key: cards[target][key] for key in ("identifier", "name")} if target else None
            waiting[user].append(row)
    for user, rows in checks.items():
        for issue, row in rows.items():
            if issue in cards:
                assigned[user].append({key: cards[issue][key] for key in ("identifier", "name", "project")} | row)
    return waiting, assigned


def _live(prefix, project):
    return Q(
        **{
            f"{prefix}__project_id": F(project),
            f"{prefix}__deleted_at": None,
            f"{prefix}__archived_at": None,
            f"{prefix}__is_draft": False,
        }
    ) & ~Q(**{f"{prefix}__state__group": "triage"})


def _newest(rows, user, project, stamp, issue):
    # One row per person and project. The caller applies each person's own scope.
    return (
        rows.order_by(user, project, f"-{stamp}")
        .distinct(user, project)
        .values_list(user, project, stamp, f"{issue}__project__identifier", f"{issue}__sequence_id")
    )


def _last_activity(workspace_id, scopes):
    """The newest shared project action by each person. Direct messages and presence are never counted."""
    project_ids = set().union(*scopes.values()) if scopes else set()
    if not project_ids:
        return {}
    users, since = list(scopes), now() - timedelta(days=FEED_DAYS)
    sources = (
        _newest(
            IssueActivity.objects.filter(
                _live("issue", "project_id"),
                Q(verb="created") | Q(field__in=MEANINGFUL) | Q(issue_comment_id__isnull=False),
                workspace_id=workspace_id,
                project_id__in=project_ids,
                actor_id__in=users,
                created_at__gte=since,
            ),
            "actor_id",
            "project_id",
            "created_at",
            "issue",
        ),
        _newest(
            # A scheduled digest is not evidence that anyone worked.
            Update.objects.filter(
                Q(item_id=None) | _live("item", "project_id"),
                project__workspace_id=workspace_id,
                project_id__in=project_ids,
                author_id__in=users,
                created_at__gte=since,
            ).exclude(kind="digest"),
            "author_id",
            "project_id",
            "created_at",
            "item",
        ),
        _newest(
            Job.objects.filter(
                _live("issue", "project_id"),
                agent__profile__workspace_id=workspace_id,
                agent__profile__user_id__in=users,
                project_id__in=project_ids,
                kind__in=["work", "qa", "linked_review", "preparation"],
                message_id=None,
                status__in=["running", "completed", "failed"],
                updated_at__gte=since,
            ),
            "agent__profile__user_id",
            "project_id",
            "updated_at",
            "issue",
        ),
        _newest(
            Record.objects.filter(
                _live("build__review__issue", "build__review__project_id"),
                build__review__workspace_id=workspace_id,
                build__review__project_id__in=project_ids,
                actor_id__in=users,
                at__gte=since,
            ),
            "actor_id",
            "build__review__project_id",
            "at",
            "build__review__issue",
        ),
    )
    latest = {}
    for rows in sources:
        for user, project, stamp, code, sequence in rows:
            if project not in scopes.get(user, ()) or (user in latest and latest[user]["at"] >= stamp):
                continue
            latest[user] = {"at": stamp, "identifier": f"{code}-{sequence}" if code else None}
    return latest


def _idle(row, tasks, checks, automation):
    """A code for why nothing is moving, or None. Never guess at a cause that is not recorded."""
    if row["paused"]:
        return "paused"
    statuses = {task["status"] for task in tasks}
    if checks or statuses & ACTIVE:
        return None
    if not row["projects"]:
        return "no_projects"
    if not row["automated"]:
        return None if tasks else "no_work"
    if not automation:
        return "automation_off"
    if not WORK_GRANTS & set(row["permissions"].split(",")):
        return "chat_only"
    if not tasks:
        return "no_work"
    if "assigned" in statuses:
        return "not_started"
    return "handed_off" if statuses & {"delivered", "manual"} else "work_paused"


def add_directory_work(workspace_id, directory, viewer_id=None):
    """Add shared work to each row. Every scope is already limited to projects the viewer can open."""
    scopes = {UUID(row["id"]): {UUID(pid) for pid in row["projects"]} for row in directory}
    agents = {UUID(row["id"]) for row in directory if row["automated"]}
    activity = {
        "qa": {},
        "questions": {},
        "requests": [],
        "summaries": {},
        "admin": _admin_viewer(workspace_id, viewer_id),
    }
    opened = _opened(workspace_id, set().union(*scopes.values()) if scopes else set())
    work = shared_work(workspace_id, scopes, activity=activity, staff=scopes.keys() - agents, opened=opened)
    runs = shared_runs(workspace_id, {user: scopes[user] for user in agents}, opened=opened)
    checks = _assigned_checks(workspace_id, scopes, opened)
    blockers = _blockers(workspace_id, scopes, opened, {UUID(task["id"]) for tasks in work.values() for task in tasks})
    waits = _waits(scopes, work, activity, checks, blockers)
    needed = {row[key] for rows in waits.values() for row in rows for key in ("issue_id", "target_id")}
    needed.update(issue for rows in checks.values() for issue in rows)
    needed.discard(None)
    cards = dict(activity.get("cards") or {})
    missing = needed - cards.keys()
    if missing:
        cards.update(_cards(opened, workspace_id, missing))
    waiting, assigned = _with_cards(waits, checks, cards)
    latest = _last_activity(workspace_id, scopes)
    automation = enabled()
    for row in directory:
        user_id = UUID(row["id"])
        row["work"] = work.get(user_id, [])
        row["waiting"] = waiting.get(user_id, [])
        row["checks"] = assigned.get(user_id, [])
        row["last_activity"] = latest.get(user_id)
        row["idle"] = _idle(row, row["work"], row["checks"], automation)
        if row["automated"]:
            row["runs"] = runs.get(user_id, [])
            row["qa"] = _short(activity["qa"].get(user_id, []))
            row["questions"] = _short(activity["questions"].get(user_id, []))
