# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

from django.urls import path

from .views import ArtifactView, NeedsTestingView, ReviewView, ReviewListView


urlpatterns = [
    path("", ReviewListView.as_view(), name="teamqa-list"),
    path("needs-testing/", NeedsTestingView.as_view(), name="teamqa-needs-testing"),
    path("<uuid:issue_id>/", ReviewView.as_view(), name="teamqa-review"),
    path(
        "<uuid:issue_id>/builds/<uuid:build_id>/runs/<str:run_id>/artifacts/<int:index>/",
        ArtifactView.as_view(),
        name="teamqa-artifact",
    ),
]
