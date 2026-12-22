# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

from django.http import FileResponse
from django.shortcuts import get_object_or_404
from rest_framework.exceptions import NotFound
from rest_framework.response import Response

from plane.team.access import TeamView, uid

from .access import issue_for, permissions, scoped_reviews, visible_projects
from .connectors import Unavailable, load_artifact, project_settings
from .models import Build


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
