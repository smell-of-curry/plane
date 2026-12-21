# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

from django.urls import path

from .views import AdoptionView, IssueFlowView, TemplateView

urlpatterns = [
    path("projects/<uuid:project_id>/templates/", TemplateView.as_view(), name="teamflow-templates"),
    path(
        "projects/<uuid:project_id>/modules/<uuid:module_id>/adoption/",
        AdoptionView.as_view(),
        name="teamflow-adoption",
    ),
    path(
        "projects/<uuid:project_id>/issues/<uuid:issue_id>/",
        IssueFlowView.as_view(),
        name="teamflow-issue",
    ),
]
