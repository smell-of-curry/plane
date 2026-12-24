# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

from collections import defaultdict

from django.db.models import F
from django.http import FileResponse
from django.shortcuts import get_object_or_404
from rest_framework.exceptions import NotFound
from rest_framework.response import Response

from plane.db.models import ModuleIssue, ProjectMember, WorkspaceMember
from plane.db.models.module import ModuleStatus
from plane.db.models.project import ROLE
from plane.db.models.state import StateGroup
from plane.team.access import TeamView, uid
from plane.team.models import Participant

from .access import issue_for, permissions, scoped_reviews, visible_projects
from .connectors import Unavailable, load_artifact, project_settings
from .models import Build, Check

_CLOSED = (StateGroup.COMPLETED, StateGroup.CANCELLED)
_DONE = (Check.Status.PASSED, Check.Status.EXCEPTION)


def needs_testing_rows(slug, user):
    """Current open QA reviews the caller can test. Identifier and title only."""
    if user.is_bot:
        return []
    reviews = [
        review
        for review in scoped_reviews()
        .filter(workspace__slug=slug, project_id__in=visible_projects(slug, user), paused=False)
        .exclude(issue__state__group__in=_CLOSED)
        .filter(reason="")
        .order_by("project__identifier", "issue__sequence_id")
        if project_settings(review.project_id)
    ]
    if not reviews:
        return []
    open_ids = set(
        Check.objects.filter(
            build__review_id__in=[review.pk for review in reviews],
            build__superseded_at=None,
            build__approved_at=None,
            build__prepared_at__isnull=False,
            revised_at=None,
        )
        .exclude(status__in=_DONE)
        .order_by()
        .values_list("build__review_id", flat=True)
        .distinct()
    )
    reviews = [review for review in reviews if review.pk in open_ids]
    if not reviews:
        return []
    allowed, titles = _access_and_titles(reviews, user)
    seen, rows = set(), []
    for review in reviews:
        if review.pk in seen or review.issue_id not in allowed:
            continue
        seen.add(review.pk)
        identifier = f"{review.project.identifier}-{review.issue.sequence_id}"
        rows.append(
            {
                "id": review.pk,
                "project_id": review.project_id,
                "identifier": identifier,
                "title": titles.get(review.issue_id) or identifier,
            }
        )
    counts = defaultdict(int)
    for row in rows:
        counts[row["title"]] += 1
    for row in rows:
        if counts[row["title"]] > 1 and row["title"] != row["identifier"]:
            row["title"] = f"{row['title']} · {row['identifier']}"
    return rows


def _access_and_titles(reviews, user):
    project_ids = {review.project_id for review in reviews}
    memberships = {
        row.project_id: row
        for row in ProjectMember.objects.filter(
            member=user, project_id__in=project_ids, is_active=True, role__gte=ROLE.MEMBER.value
        ).select_related("project", "member")
    }
    admin_workspaces = set(
        WorkspaceMember.objects.filter(
            member=user,
            is_active=True,
            role=ROLE.ADMIN.value,
            workspace_id__in={row.project.workspace_id for row in memberships.values()},
        ).values_list("workspace_id", flat=True)
    )
    manage_projects = {
        project_id
        for project_id, membership in memberships.items()
        if membership.role == ROLE.ADMIN.value
        or membership.member_id == membership.project.project_lead_id
        or membership.project.workspace_id in admin_workspaces
    }
    qa_projects = set(
        Participant.objects.filter(
            user=user,
            room__project_id__in=set(memberships) - manage_projects,
            room__workspace_id=F("room__project__workspace_id"),
            room__kind="group",
            room__purpose="qa",
        ).values_list("room__project_id", flat=True)
    )
    names, led, inactive = defaultdict(list), set(), set()
    scoped = {review.issue_id: review for review in reviews}
    links = ModuleIssue.objects.filter(
        issue_id__in=scoped,
        module__deleted_at__isnull=True,
    ).values_list(
        "issue_id",
        "project_id",
        "workspace_id",
        "module__name",
        "module__lead_id",
        "module__project_id",
        "module__workspace_id",
        "module__status",
        "module__archived_at",
    )
    for issue_id, project_id, workspace_id, name, lead_id, module_project, module_workspace, status, archived in links:
        review = scoped.get(issue_id)
        if (
            not review
            or project_id != review.project_id
            or workspace_id != review.workspace_id
            or module_project != review.project_id
            or module_workspace != review.workspace_id
        ):
            continue
        if archived or status != ModuleStatus.IN_PROGRESS:
            inactive.add(issue_id)
        if name:
            names[issue_id].append(name)
        if lead_id == user.pk:
            led.add(issue_id)
    allowed, titles = set(), {}
    for review in reviews:
        if review.issue_id in inactive or review.project_id not in memberships:
            continue
        if review.project_id in manage_projects or review.project_id in qa_projects or review.issue_id in led:
            allowed.add(review.issue_id)
        unique = list(dict.fromkeys(names.get(review.issue_id, [])))
        titles[review.issue_id] = (
            unique[0] if len(unique) == 1 else f"{review.project.identifier}-{review.issue.sequence_id}"
        )
    return allowed, titles


class NeedsTestingView(TeamView):
    def get(self, request, slug):
        return Response(needs_testing_rows(slug, request.user))


class ReviewListView(TeamView):
    def get(self, request, slug):
        from .presentation import list_data

        reviews = scoped_reviews().filter(project_id__in=visible_projects(slug, request.user))
        return Response(list_data(reviews, request.user))


class ReviewView(TeamView):
    def get(self, request, slug, issue_id):
        from .presentation import review_data

        issue = issue_for(slug, issue_id, request.user, require_config=False)
        if not project_settings(issue.project_id):
            return Response({"enabled": False, "related": []})
        build_id = request.query_params.get("build")
        return Response(review_data(issue, request.user, uid(build_id) if build_id else None))

    def post(self, request, slug, issue_id):
        from .actions import perform
        from .presentation import review_data

        issue = issue_for(slug, issue_id, request.user)
        perform(issue, request.user, request.data)
        issue = issue_for(slug, issue_id, request.user)
        return Response(review_data(issue, request.user))


class ArtifactView(TeamView):
    def get(self, request, slug, issue_id, build_id, run_id, index):
        issue = issue_for(slug, issue_id, request.user)
        permissions(issue, request.user)
        review = get_object_or_404(scoped_reviews(), pk=issue_id)
        build = get_object_or_404(Build, review=review, pk=build_id)
        if build.evidence.get("server") == "BETA":
            raise NotFound("Artifact unavailable.")
        run = build.evidence.get("run") or {}
        if run.get("id") != run_id:
            archive = build.records.filter(action="bot run", details__run__id=run_id).first()
            run = archive.details["run"] if archive else {}
        file = next((item for item in run.get("artifacts", []) if item["index"] == index), None)
        if not file:
            raise NotFound("Artifact unavailable.")
        try:
            body, mime = load_artifact(run["id"], index, file["kind"])
        except Unavailable as exc:
            raise NotFound(str(exc)) from None
        try:
            current = issue_for(slug, issue_id, request.user)
            if current.project_id != review.project_id or current.workspace_id != review.workspace_id:
                raise NotFound("Artifact unavailable.")
            response = FileResponse(body, content_type=mime)
        except Exception:
            body.close()
            raise
        response["X-Content-Type-Options"] = "nosniff"
        response["Content-Security-Policy"] = "default-src 'none'; img-src 'self'; media-src 'self'; sandbox"
        response["Cache-Control"] = "private, no-store"
        response["Referrer-Policy"] = "no-referrer"
        return response
