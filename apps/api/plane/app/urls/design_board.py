# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only

from django.urls import path

from plane.app.views.design_board import (
    BoardItemDetailEndpoint,
    BoardItemListEndpoint,
    DesignBoardDetailEndpoint,
    DesignBoardListEndpoint,
)

base = "workspaces/<str:slug>/projects/<uuid:project_id>/boards/"
urlpatterns = [
    path(base, DesignBoardListEndpoint.as_view(), name="design-boards"),
    path(base + "<uuid:board_id>/", DesignBoardDetailEndpoint.as_view(), name="design-board"),
    path(base + "<uuid:board_id>/items/", BoardItemListEndpoint.as_view(), name="design-board-items"),
    path(base + "<uuid:board_id>/items/<uuid:item_id>/", BoardItemDetailEndpoint.as_view(), name="design-board-item"),
]
