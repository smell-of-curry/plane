# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

from django.urls import path
from . import feed, messages, rooms
from .inspection import AgentActivityView
from .mobile import MobileAndroidView, MobileAppsView

urlpatterns = [
    path("mobile/", MobileAppsView.as_view()),
    path("mobile/android/", MobileAndroidView.as_view()),
    path("index/", rooms.IndexView.as_view()),
    path("stream/", rooms.StreamView.as_view()),
    path("profile/", feed.OwnProfileView.as_view()),
    path("profile/<uuid:user_id>/", feed.ProfileView.as_view()),
    path("agents/<uuid:user_id>/", rooms.AgentView.as_view()),
    path("agents/<uuid:user_id>/activity/", AgentActivityView.as_view()),
    path("alerts/<uuid:alert_id>/", rooms.AlertView.as_view()),
    path("notifications/read/", rooms.NotificationsReadView.as_view()),
    path("feed/", feed.FeedView.as_view()),
    path("preferences/", feed.PreferencesView.as_view()),
    path("sidebar/", feed.SidebarView.as_view()),
    path("device/", feed.DeviceView.as_view()),
    path("rooms/", rooms.RoomView.as_view()),
    path("rooms/<uuid:room_id>/", rooms.RoomView.as_view()),
    path("rooms/<uuid:room_id>/typing/", rooms.TypingView.as_view()),
    path("rooms/<uuid:room_id>/messages/", messages.MessagesView.as_view()),
    path("messages/<int:message_id>/", messages.MessageView.as_view()),
    path("files/<uuid:file_id>/", messages.FileView.as_view()),
]
