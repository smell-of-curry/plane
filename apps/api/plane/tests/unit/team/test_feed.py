# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Regression coverage for team feed, directory, profile, preferences, and devices."""

from datetime import timedelta
from unittest import mock
from uuid import uuid4

import pytest
from django.db import connection
from django.test.utils import CaptureQueriesContext
from django.utils import timezone
from rest_framework.test import APIRequestFactory, force_authenticate

from plane.db.models import (
    FileAsset,
    Issue,
    IssueActivity,
    IssueAssignee,
    IssueRelation,
    Module,
    ModuleIssue,
    Project,
    ProjectMember,
    User,
    WorkspaceMember,
)
from plane.team.feed import DeviceView, FeedView, PreferencesView, ProfileView, people, preferences
from plane.team.models import Agent, Device, Message, Participant, Profile, Room, Update
from plane.team.rooms import serialize_rooms
from plane.teamqa.models import Build, Review

pytestmark = pytest.mark.unit

SECRET = "direct-room-secret-body"
GROUP_SECRET = "group-room-secret-body"
PRIVATE_TEXT = "private-project-update"
HIDDEN_TEXT = "unjoined-project-update"
MOVED_TEXT = "moved-issue-activity"


def _user(email, **kwargs):
    return User.objects.create(email=email, username=email.split("@")[0], display_name=email.split("@")[0], **kwargs)


def _call(view, user, method, path, data=None, **kwargs):
    factory = APIRequestFactory()
    if method == "GET":
        request = factory.get(path)
    else:
        request = factory.post(path, data=data or {}, format="json")
    force_authenticate(request, user=user)
    with mock.patch("plane.team.feed.refresh"):
        return view.as_view()(request, **kwargs)


@pytest.fixture
def team_env(db, workspace, create_user):
    teammate = _user("teammate@plane.so")
    WorkspaceMember.objects.create(workspace=workspace, member=teammate, role=15)
    guest = _user("guest@plane.so")
    WorkspaceMember.objects.create(workspace=workspace, member=guest, role=5)
    outsider = _user("outsider@plane.so")
    WorkspaceMember.objects.create(workspace=workspace, member=outsider, role=15)
    bot = _user("seed-bot@plane.so", is_bot=True)
    WorkspaceMember.objects.create(workspace=workspace, member=bot, role=15)
    agent_user = _user("review-agent@plane.so", is_bot=True)
    WorkspaceMember.objects.create(workspace=workspace, member=agent_user, role=15)
    lonely_agent = _user("lonely-agent@plane.so", is_bot=True)
    WorkspaceMember.objects.create(workspace=workspace, member=lonely_agent, role=15)

    project = Project.objects.create(name="Team", identifier="TEAM", workspace=workspace, created_by=create_user)
    hidden = Project.objects.create(name="Hidden", identifier="HID", workspace=workspace, created_by=create_user)
    private = Project.objects.create(name="Private", identifier="PRIV", workspace=workspace, created_by=create_user)
    other = Project.objects.create(name="Other", identifier="OTH", workspace=workspace, created_by=create_user)
    for member, role in ((create_user, 20), (teammate, 15), (agent_user, 15)):
        ProjectMember.objects.create(project=project, member=member, workspace=workspace, role=role)
    ProjectMember.objects.create(project=hidden, member=outsider, workspace=workspace, role=15)
    ProjectMember.objects.create(project=private, member=create_user, workspace=workspace, role=20)
    ProjectMember.objects.create(project=private, member=teammate, workspace=workspace, role=15)
    ProjectMember.objects.create(project=other, member=lonely_agent, workspace=workspace, role=15)

    issue = Issue.objects.create(name="Visible item", project=project, workspace=workspace, created_by=create_user)
    hidden_issue = Issue.objects.create(name="Hidden item", project=hidden, workspace=workspace, created_by=outsider)
    moved = Issue.objects.create(name="Moved item", project=project, workspace=workspace, created_by=create_user)
    blocker = Issue.objects.create(name="Blocker item", project=project, workspace=workspace, created_by=teammate)
    IssueAssignee.objects.create(issue=issue, assignee=teammate, project=project, workspace=workspace)

    agent_profile = Profile.objects.create(workspace=workspace, user=agent_user, role="QA")
    agent = Agent.objects.create(
        profile=agent_profile,
        owner=create_user,
        role="qa",
        space="space",
        bot="review",
        paused=False,
        permissions=["review"],
    )
    agent.projects.add(project)
    lonely_profile = Profile.objects.create(workspace=workspace, user=lonely_agent)
    lonely = Agent.objects.create(
        profile=lonely_profile, owner=create_user, role="qa", space="space", bot="lonely", paused=True
    )
    lonely.projects.add(other)

    Profile.objects.create(
        workspace=workspace,
        user=create_user,
        role="Lead",
        team="Core",
        skills="python",
        preferences={"email": True, "push": True, "digest": False},
    )
    Profile.objects.create(workspace=workspace, user=teammate, role="Dev", team="Core")

    project_room = Room.objects.create(
        workspace=workspace, project=project, kind="project", name="Team", identity=f"project:{project.id}"
    )
    issue_room = Room.objects.create(
        workspace=workspace,
        project=project,
        issue=issue,
        kind="issue",
        name="Issue",
        identity=f"issue:{issue.id}",
    )
    direct = Room.objects.create(workspace=workspace, kind="direct", name="Direct", identity=f"direct:{teammate.id}")
    group = Room.objects.create(workspace=workspace, kind="group", name="Group", identity=f"group:{uuid4()}")
    for room in (direct, group):
        Participant.objects.create(room=room, user=create_user)
        Participant.objects.create(room=room, user=teammate)

    Message.objects.create(room=project_room, author=teammate, text="Project room hello")
    Message.objects.create(room=issue_room, author=create_user, text="Issue room hello", item=issue)
    Message.objects.create(room=direct, author=teammate, text=SECRET)
    Message.objects.create(room=group, author=teammate, text=GROUP_SECRET)
    Update.objects.create(project=project, author=teammate, text="Focus on feed")
    Update.objects.create(project=hidden, author=outsider, text=HIDDEN_TEXT)
    Update.objects.create(project=private, author=teammate, text=PRIVATE_TEXT)
    IssueActivity.objects.create(
        issue=issue,
        project=project,
        workspace=workspace,
        actor=teammate,
        verb="updated",
        field="state",
        comment="updated the state to",
        new_value="Done",
    )
    IssueActivity.objects.create(
        issue=issue,
        project=project,
        workspace=workspace,
        actor=teammate,
        verb="updated",
        field="sort_order",
        comment="updated the sort order",
        new_value="1",
    )
    IssueRelation.objects.create(
        issue=issue, related_issue=blocker, relation_type="blocked_by", project=project, workspace=workspace
    )
    return {
        "workspace": workspace,
        "me": create_user,
        "teammate": teammate,
        "guest": guest,
        "outsider": outsider,
        "bot": bot,
        "agent_user": agent_user,
        "lonely_agent": lonely_agent,
        "project": project,
        "hidden": hidden,
        "private": private,
        "other": other,
        "issue": issue,
        "hidden_issue": hidden_issue,
        "moved": moved,
        "blocker": blocker,
        "project_room": project_room,
        "issue_room": issue_room,
        "direct": direct,
        "group": group,
    }


@pytest.mark.django_db
def test_preferences_defaults_and_opt_outs(team_env):
    assert preferences(None) == {
        "email": True,
        "push": True,
        "digest": False,
        "quiet_start": "",
        "quiet_end": "",
    }
    profile = Profile.objects.get(user=team_env["me"])
    profile.preferences = {"email": False, "push": False, "digest": True, "quiet_start": "22:00", "quiet_end": "07:00"}
    assert preferences(profile)["email"] is False
    assert preferences(profile)["push"] is False
    assert preferences(profile)["digest"] is True


@pytest.mark.django_db
def test_people_directory_scope_and_privacy(team_env):
    rows = people(team_env["workspace"].id, team_env["me"].id)
    ids = {row["id"] for row in rows}
    assert str(team_env["me"].id) in ids
    assert str(team_env["teammate"].id) in ids
    assert str(team_env["guest"].id) not in ids
    assert str(team_env["bot"].id) not in ids
    assert str(team_env["agent_user"].id) in ids
    assert str(team_env["lonely_agent"].id) not in ids
    me = next(row for row in rows if row["id"] == str(team_env["me"].id))
    agent = next(row for row in rows if row["id"] == str(team_env["agent_user"].id))
    teammate = next(row for row in rows if row["id"] == str(team_env["teammate"].id))
    assert "email" not in me
    assert me["role"] == "Lead"
    assert str(team_env["project"].id) in me["projects"]
    assert str(team_env["hidden"].id) not in me["projects"]
    assert str(team_env["hidden"].id) not in teammate["projects"]
    assert agent["automated"] is True
    assert agent["owner"] == str(team_env["me"].id)
    assert agent["permissions"] == "review"
    assert agent["projects"] == [str(team_env["project"].id)]
    blob = str(rows)
    assert "teammate@plane.so" not in blob
    assert SECRET not in blob


@pytest.mark.django_db
def test_feed_includes_project_sources_and_hides_private_rooms(team_env, monkeypatch):
    monkeypatch.setenv("TEAM_PRIVATE_PROJECTS", str(team_env["private"].id))
    response = _call(FeedView, team_env["me"], "GET", "/feed/", slug=team_env["workspace"].slug)
    assert response.status_code == 200
    posts = response.data["posts"]
    texts = [post["text"] for post in posts]
    kinds = {post["kind"] for post in posts}
    assert any("Focus on feed" in text for text in texts)
    assert any("Project room hello" in text for text in texts)
    assert any("Issue room hello" in text for text in texts)
    assert any("updated the state to" in text for text in texts)
    assert any("blocked by" in text for text in texts)
    assert "update" in kinds and "message" in kinds and "activity" in kinds and "blocker" in kinds
    blob = str(posts)
    assert SECRET not in blob
    assert GROUP_SECRET not in blob
    assert PRIVATE_TEXT not in blob
    assert HIDDEN_TEXT not in blob
    assert all(
        post["room_id"] in (None, str(team_env["project_room"].id), str(team_env["issue_room"].id)) for post in posts
    )
    assert "sort order" not in blob


@pytest.mark.django_db
def test_home_collapses_busy_multi_author_conversations_without_misattribution(team_env):
    room = team_env["project_room"]
    for i in range(72):
        latest = Message.objects.create(room=room, author=team_env["me" if i % 2 else "teammate"], text=f"Line {i}")
    response = _call(FeedView, team_env["me"], "GET", "/feed/", slug=team_env["workspace"].slug)
    entries = [p for p in response.data["posts"] if p["room_id"] == str(room.id)]
    assert len(entries) == 1
    post = entries[0]
    assert post["message_count"] == 73
    assert post["message_id"] == latest.pk
    assert post["author_id"] == str(latest.author_id)
    assert post["text"] == "Line 71"


@pytest.mark.django_db
def test_feed_excludes_moved_and_deleted_issue_content(team_env):
    moved = team_env["moved"]
    IssueActivity.objects.create(
        issue=moved,
        project=team_env["project"],
        workspace=team_env["workspace"],
        actor=team_env["me"],
        verb="updated",
        field="state",
        comment=MOVED_TEXT,
        new_value="Done",
    )
    Message.objects.create(room=team_env["project_room"], author=team_env["me"], text="moved item note", item=moved)
    moved.project = team_env["other"]
    moved.save()
    deleted = Issue.objects.create(
        name="Deleted item", project=team_env["project"], workspace=team_env["workspace"], created_by=team_env["me"]
    )
    IssueActivity.objects.create(
        issue=deleted,
        project=team_env["project"],
        workspace=team_env["workspace"],
        actor=team_env["me"],
        verb="created",
        comment="created the deleted issue",
    )
    deleted.delete()
    response = _call(FeedView, team_env["me"], "GET", "/feed/", slug=team_env["workspace"].slug)
    blob = str(response.data["posts"])
    assert MOVED_TEXT not in blob
    assert "moved item note" not in blob
    assert "created the deleted issue" not in blob


@pytest.mark.django_db
def test_feed_ready_review_and_seen(team_env):
    review = Review.objects.create(
        issue=team_env["issue"], project=team_env["project"], workspace=team_env["workspace"], paused=False
    )
    Build.objects.create(
        review=review,
        fingerprint="abc",
        evidence={},
        prepared_at=timezone.now(),
    )
    response = _call(FeedView, team_env["me"], "GET", "/feed/", slug=team_env["workspace"].slug)
    assert any(post["kind"] == "review" for post in response.data["posts"])
    seen = _call(FeedView, team_env["me"], "POST", "/feed/", data={"seen": True}, slug=team_env["workspace"].slug)
    assert seen.status_code == 200
    assert seen.data["last_visit"]
    profile = Profile.objects.get(workspace=team_env["workspace"], user=team_env["me"])
    assert profile.visited is not None


@pytest.mark.django_db
def test_feed_post_requires_joined_public_project(team_env, monkeypatch):
    monkeypatch.setenv("TEAM_PRIVATE_PROJECTS", str(team_env["private"].id))
    created = _call(
        FeedView,
        team_env["me"],
        "POST",
        "/feed/",
        data={"text": "Shipping today", "project_id": str(team_env["project"].id)},
        slug=team_env["workspace"].slug,
    )
    assert created.status_code == 200
    assert created.data["text"] == "Shipping today"
    assert created.data["kind"] == "update"
    denied = _call(
        FeedView,
        team_env["me"],
        "POST",
        "/feed/",
        data={"text": "Nope", "project_id": str(team_env["hidden"].id)},
        slug=team_env["workspace"].slug,
    )
    assert denied.status_code == 403
    private = _call(
        FeedView,
        team_env["me"],
        "POST",
        "/feed/",
        data={"text": "Nope", "project_id": str(team_env["private"].id)},
        slug=team_env["workspace"].slug,
    )
    assert private.status_code == 403


@pytest.mark.django_db
def test_profile_get_and_edit(team_env):
    response = _call(
        ProfileView,
        team_env["me"],
        "GET",
        "/profile/",
        slug=team_env["workspace"].slug,
        user_id=str(team_env["teammate"].id),
    )
    assert response.status_code == 200
    assert response.data["person"]["id"] == str(team_env["teammate"].id)
    assert any(item["name"] == "Visible item" for item in response.data["work"])
    hidden = _call(
        ProfileView,
        team_env["me"],
        "GET",
        "/profile/",
        slug=team_env["workspace"].slug,
        user_id=str(team_env["lonely_agent"].id),
    )
    assert hidden.status_code == 404
    saved = _call(
        ProfileView,
        team_env["me"],
        "POST",
        "/profile/",
        data={"role": "Captain", "timezone": "UTC", "focus": "feed"},
        slug=team_env["workspace"].slug,
    )
    assert saved.status_code == 200
    assert saved.data["role"] == "Captain"
    assert saved.data["focus"] == "feed"
    bad = _call(
        ProfileView,
        team_env["me"],
        "POST",
        "/profile/",
        data={"timezone": "Not/AZone"},
        slug=team_env["workspace"].slug,
    )
    assert bad.status_code == 400


@pytest.mark.django_db
def test_preferences_and_device_token(team_env):
    saved = _call(
        PreferencesView,
        team_env["me"],
        "POST",
        "/preferences/",
        data={"email": False, "push": True, "digest": True, "quiet_start": "21:30", "quiet_end": "06:15"},
        slug=team_env["workspace"].slug,
    )
    assert saved.status_code == 200
    assert saved.data["email"] is False
    assert saved.data["digest"] is True
    bad = _call(
        PreferencesView,
        team_env["me"],
        "POST",
        "/preferences/",
        data={"quiet_start": "9:00"},
        slug=team_env["workspace"].slug,
    )
    assert bad.status_code == 400
    token = "ExponentPushToken[device-one]"
    first = _call(
        DeviceView, team_env["me"], "POST", "/device/", data={"token": token}, slug=team_env["workspace"].slug
    )
    assert first.status_code == 200
    other_profile = Profile.objects.get(user=team_env["teammate"])
    Device.objects.filter(token=token).update(profile=other_profile)
    moved = _call(
        DeviceView, team_env["me"], "POST", "/device/", data={"token": token}, slug=team_env["workspace"].slug
    )
    assert moved.status_code == 200
    device = Device.objects.get(token=token)
    assert device.profile.user_id == team_env["me"].id
    removed = _call(
        DeviceView,
        team_env["me"],
        "POST",
        "/device/",
        data={"token": token, "remove": True},
        slug=team_env["workspace"].slug,
    )
    assert removed.status_code == 200
    assert not Device.objects.filter(token=token).exists()
    invalid = _call(
        DeviceView, team_env["me"], "POST", "/device/", data={"token": "not-a-token"}, slug=team_env["workspace"].slug
    )
    assert invalid.status_code == 400


@pytest.mark.django_db
def test_guest_cannot_read_feed(team_env):
    response = _call(FeedView, team_env["guest"], "GET", "/feed/", slug=team_env["workspace"].slug)
    assert response.status_code == 403


@pytest.mark.django_db
def test_grouped_project_messages(team_env):
    room = team_env["project_room"]
    first = Message.objects.create(room=room, author=team_env["teammate"], text="burst one")
    second = Message.objects.create(room=room, author=team_env["teammate"], text="burst two")
    Message.objects.filter(pk=first.pk).update(created_at=timezone.now() - timedelta(minutes=1))
    Message.objects.filter(pk=second.pk).update(created_at=timezone.now())
    response = _call(FeedView, team_env["me"], "GET", "/feed/", slug=team_env["workspace"].slug)
    grouped = [post for post in response.data["posts"] if "burst one" in post["text"] and "burst two" in post["text"]]
    assert len(grouped) == 1
    assert grouped[0]["message_id"] == second.id


@pytest.mark.django_db
def test_people_bulk_queries_stay_flat(team_env):
    workspace_id = team_env["workspace"].id
    viewer_id = team_env["me"].id
    with CaptureQueriesContext(connection) as baseline:
        people(workspace_id, viewer_id)
    for index in range(8):
        extra = _user(f"bulk{index}@plane.so")
        WorkspaceMember.objects.create(workspace=team_env["workspace"], member=extra, role=15)
        ProjectMember.objects.create(
            project=team_env["project"], member=extra, workspace=team_env["workspace"], role=15
        )
    with CaptureQueriesContext(connection) as grown:
        rows = people(workspace_id, viewer_id)
    assert len(rows) >= 10
    assert len(grown) <= len(baseline) + 2


@pytest.mark.django_db
def test_unmapped_bot_stays_hidden(team_env):
    rows = people(team_env["workspace"].id, team_env["me"].id)
    ids = {row["id"] for row in rows}
    assert str(team_env["bot"].id) not in ids
    blob = str(rows)
    assert "seed-bot" not in blob


@pytest.mark.django_db
def test_private_projects_hidden_from_directory_and_work(team_env, monkeypatch):
    monkeypatch.setenv("TEAM_PRIVATE_PROJECTS", str(team_env["private"].id))
    private_issue = Issue.objects.create(
        name="Private assigned",
        project=team_env["private"],
        workspace=team_env["workspace"],
        created_by=team_env["me"],
    )
    IssueAssignee.objects.create(
        issue=private_issue,
        assignee=team_env["teammate"],
        project=team_env["private"],
        workspace=team_env["workspace"],
    )
    rows = people(team_env["workspace"].id, team_env["me"].id)
    me = next(row for row in rows if row["id"] == str(team_env["me"].id))
    teammate = next(row for row in rows if row["id"] == str(team_env["teammate"].id))
    assert str(team_env["private"].id) not in me["projects"]
    assert str(team_env["private"].id) not in teammate["projects"]
    assert str(team_env["project"].id) in me["projects"]
    response = _call(
        ProfileView,
        team_env["me"],
        "GET",
        "/profile/",
        slug=team_env["workspace"].slug,
        user_id=str(team_env["teammate"].id),
    )
    assert response.status_code == 200
    names = [item["name"] for item in response.data["work"]]
    assert "Visible item" in names
    assert "Private assigned" not in names
    blob = str(response.data)
    assert str(team_env["private"].id) not in blob
    feed = _call(FeedView, team_env["me"], "GET", "/feed/", slug=team_env["workspace"].slug)
    assert PRIVATE_TEXT not in str(feed.data["posts"])
    assert all(post["project_id"] != str(team_env["private"].id) for post in feed.data["posts"])


@pytest.mark.django_db
def test_profile_devices_and_backup(team_env):
    saved = _call(
        ProfileView,
        team_env["me"],
        "POST",
        "/profile/",
        data={"devices": ["PC", "Nintendo Switch"], "backup": str(team_env["teammate"].id)},
        slug=team_env["workspace"].slug,
    )
    assert saved.status_code == 200
    assert saved.data["devices"] == ["PC", "Nintendo Switch"]
    assert saved.data["backup"] == str(team_env["teammate"].id)
    profile = Profile.objects.get(workspace=team_env["workspace"], user=team_env["me"])
    assert profile.devices == ["PC", "Nintendo Switch"]
    assert profile.backup == str(team_env["teammate"].id)
    cleared = _call(
        ProfileView,
        team_env["me"],
        "POST",
        "/profile/",
        data={"devices": [], "backup": ""},
        slug=team_env["workspace"].slug,
    )
    assert cleared.status_code == 200
    assert cleared.data["devices"] == []
    assert cleared.data["backup"] == ""
    duplicate = _call(
        ProfileView,
        team_env["me"],
        "POST",
        "/profile/",
        data={"devices": ["PC", "PC"]},
        slug=team_env["workspace"].slug,
    )
    assert duplicate.status_code == 400
    unknown = _call(
        ProfileView,
        team_env["me"],
        "POST",
        "/profile/",
        data={"devices": ["PC", "Steam Deck"]},
        slug=team_env["workspace"].slug,
    )
    assert unknown.status_code == 400
    named = _call(
        ProfileView,
        team_env["me"],
        "POST",
        "/profile/",
        data={"backup": "teammate"},
        slug=team_env["workspace"].slug,
    )
    assert named.status_code == 400
    outsider = _call(
        ProfileView,
        team_env["me"],
        "POST",
        "/profile/",
        data={"backup": str(team_env["outsider"].id)},
        slug=team_env["workspace"].slug,
    )
    assert outsider.status_code == 400
    self_backup = _call(
        ProfileView,
        team_env["me"],
        "POST",
        "/profile/",
        data={"backup": str(team_env["me"].id)},
        slug=team_env["workspace"].slug,
    )
    assert self_backup.status_code == 400
    hidden_agent = _call(
        ProfileView,
        team_env["me"],
        "POST",
        "/profile/",
        data={"backup": str(team_env["lonely_agent"].id)},
        slug=team_env["workspace"].slug,
    )
    assert hidden_agent.status_code == 400


@pytest.mark.django_db
def test_workspace_admin_can_manage_member_profile_but_not_bot_or_other_roles(team_env):
    workspace = team_env["workspace"]
    teammate = team_env["teammate"]
    saved = _call(
        ProfileView, team_env["me"], "POST", f"/profile/{teammate.id}/", data={"role": "Senior Dev"},
        slug=workspace.slug, user_id=str(teammate.id),
    )
    assert saved.status_code == 200
    assert Profile.objects.get(workspace=workspace, user=teammate).role == "Senior Dev"

    invalid = _call(
        ProfileView, team_env["me"], "POST", f"/profile/{teammate.id}/", data={"role": "x" * 101},
        slug=workspace.slug, user_id=str(teammate.id),
    )
    assert invalid.status_code == 400

    denied = _call(
        ProfileView, teammate, "POST", f"/profile/{team_env['outsider'].id}/", data={"role": "Lead"},
        slug=workspace.slug, user_id=str(team_env["outsider"].id),
    )
    assert denied.status_code == 403
    bot = _call(
        ProfileView, team_env["me"], "POST", f"/profile/{team_env['bot'].id}/", data={"role": "Lead"},
        slug=workspace.slug, user_id=str(team_env["bot"].id),
    )
    assert bot.status_code == 404
    guest = team_env["guest"]
    unavailable = _call(
        ProfileView, team_env["me"], "POST", f"/profile/{guest.id}/", data={"role": "Lead"},
        slug=workspace.slug, user_id=str(guest.id),
    )
    assert unavailable.status_code == 404
    assert not Profile.objects.filter(workspace=workspace, user=guest).exists()
    assert WorkspaceMember.objects.get(workspace=workspace, member=teammate).role == 15


@pytest.mark.django_db
def test_guest_can_edit_own_team_fields_without_access_to_other_people(team_env):
    from rest_framework.test import APIClient

    env = team_env
    guest = env["guest"]
    workspace = env["workspace"]
    client = APIClient()
    client.force_authenticate(user=guest)
    base = f"/api/workspaces/{workspace.slug}/team/"
    membership = WorkspaceMember.objects.get(workspace=workspace, member=guest)
    url = base + "profile/"
    Profile.objects.create(workspace=workspace, user=guest, backup=str(env["me"].pk))
    with mock.patch("plane.team.feed.people", side_effect=AssertionError("must not read directory")):
        before = client.get(url)
        assert before.status_code == 200
        assert before.data["id"] == str(guest.id) and before.data["projects"] == [] and before.data["backup"] == ""
        edits = {"role": "Artist", "availability": "Weekends", "timezone": "Europe/Paris", "devices": ["Xbox"]}
        with mock.patch("plane.team.feed.refresh"):
            saved = client.post(url, edits, format="json")
        assert saved.status_code == 200
        after = client.get(url)
        assert all(after.data[key] == value for key, value in edits.items())
        for update in ({"devices": ["Fake"]}, {"timezone": "Invalid/Zone"}, {"backup": str(env["me"].pk)},
                       {"user_id": str(env["me"].pk)}, {"permissions": ["work"]}):
            assert client.post(url, update, format="json").status_code == 400
    membership.refresh_from_db()
    assert membership.role == 5 and not ProjectMember.objects.filter(member=guest, workspace=workspace).exists()
    assert Profile.objects.get(workspace=workspace, user=guest).backup == str(env["me"].pk)
    for route in ["index/", "feed/", f"profile/{env['me'].id}/"]:
        assert client.get(base + route).status_code == 403
    assert client.post(base + f"profile/{env['me'].id}/", edits, format="json").status_code == 403
    membership.is_active = False
    membership.save(update_fields=["is_active"])
    assert client.get(url).status_code == 403
    assert client.post(url, edits, format="json").status_code == 403


def test_repeated_stages_use_one_module_lookup(team_env):
    from plane.db.models import Module, ModuleIssue
    from plane.team.feed import feed_posts

    project, actor = team_env["project"], team_env["me"]
    module = Module.objects.create(project=project, name="Winter update")
    stage = Issue.objects.create(project=project, name="Review", created_by=actor)
    ModuleIssue.objects.create(project=project, module=module, issue=stage)
    for index in range(12):
        Update.objects.create(project=project, item=stage, author=actor, text=f"Activity {index}")
    with CaptureQueriesContext(connection) as queries:
        rows = feed_posts(project.workspace_id, actor.id)
    assert sum(1 for q in queries if 'FROM "module_issues"' in q["sql"]) == 1
    assert sum(1 for row in rows if row["item"] and row["item"]["name"] == "Winter update · Review") >= 12


def test_repeated_device_registration_only_refreshes_on_change(team_env):
    user, workspace = team_env["me"], team_env["workspace"]
    factory = APIRequestFactory()

    def register(remove=False):
        request = factory.post("/device/", {"token": "ExpoPushToken[phone]", "remove": remove}, format="json")
        force_authenticate(request, user=user)
        assert DeviceView.as_view()(request, slug=workspace.slug).status_code == 200

    with mock.patch("plane.team.feed.refresh") as notify:
        register()
        register()
        notify.assert_called_once_with(workspace.id, [user.id])
        notify.reset_mock()
        register(remove=True)
        register(remove=True)
        notify.assert_called_once_with(workspace.id, [user.id])


def _avatar_asset(user):
    asset = FileAsset.objects.create(
        attributes={"name": "avatar.png", "type": "image/png", "size": 1024},
        asset="avatar.png",
        size=1024,
        user=user,
        entity_type=FileAsset.EntityTypeContext.USER_AVATAR,
    )
    User.objects.filter(pk=user.pk).update(avatar_asset=asset, avatar="https://cdn.example/fallback.png")
    return asset


@pytest.mark.django_db
def test_people_hydrates_avatars_without_per_user_queries(team_env):
    asset = _avatar_asset(team_env["me"])
    User.objects.filter(pk=team_env["teammate"].pk).update(avatar="https://cdn.example/teammate.png")
    workspace_id, viewer_id = team_env["workspace"].id, team_env["me"].id
    with CaptureQueriesContext(connection) as baseline:
        rows = people(workspace_id, viewer_id)
    me = next(row for row in rows if row["id"] == str(team_env["me"].id))
    teammate = next(row for row in rows if row["id"] == str(team_env["teammate"].id))
    assert me["avatar"] == f"/api/assets/v2/static/{asset.id}/"
    assert teammate["avatar"] == "https://cdn.example/teammate.png"
    extras = []
    for index in range(6):
        extra = _user(f"avatar{index}@plane.so")
        WorkspaceMember.objects.create(workspace=team_env["workspace"], member=extra, role=15)
        ProjectMember.objects.create(
            project=team_env["project"], member=extra, workspace=team_env["workspace"], role=15
        )
        extras.append((_avatar_asset(extra), extra))
    with CaptureQueriesContext(connection) as grown:
        grown_rows = people(workspace_id, viewer_id)
    assert len(grown) <= len(baseline)
    assert sum('FROM "file_assets"' in query["sql"] for query in grown) <= 1
    by_id = {row["id"]: row for row in grown_rows}
    for extra_asset, extra in extras:
        assert by_id[str(extra.id)]["avatar"] == f"/api/assets/v2/static/{extra_asset.id}/"


@pytest.mark.django_db
def test_people_reads_fresh_agent_permissions_and_profile_fields(team_env):
    agent_user = team_env["agent_user"]
    Agent.objects.filter(profile__user=agent_user).update(permissions=["chat", "work"], paused=True, role="ops")
    Profile.objects.filter(workspace=team_env["workspace"], user=team_env["teammate"]).update(
        role="Staff", team="Ops", skills="go", focus="ship", availability="mornings", timezone="Europe/Paris"
    )
    rows = people(team_env["workspace"].id, team_env["me"].id)
    agent = next(row for row in rows if row["id"] == str(agent_user.id))
    teammate = next(row for row in rows if row["id"] == str(team_env["teammate"].id))
    assert agent["permissions"] == "chat,work"
    assert agent["paused"] is True
    assert agent["agent_role"] == "ops"
    assert agent["owner"] == str(team_env["me"].id)
    assert teammate["role"] == "Staff"
    assert teammate["team"] == "Ops"
    assert teammate["skills"] == "go"
    assert teammate["focus"] == "ship"
    assert teammate["availability"] == "mornings"
    assert teammate["timezone"] == "Europe/Paris"
    assert people(team_env["workspace"].id, team_env["guest"].id) == []


@pytest.mark.django_db
def test_people_agent_scope_ignores_soft_deleted_configured_projects(team_env):
    agent = Agent.objects.get(profile__user=team_env["agent_user"])
    extra = Project.objects.create(
        name="Scoped", identifier="SCP", workspace=team_env["workspace"], created_by=team_env["me"]
    )
    ProjectMember.objects.create(
        project=extra, member=team_env["me"], workspace=team_env["workspace"], role=20
    )
    ProjectMember.objects.create(
        project=extra, member=team_env["agent_user"], workspace=team_env["workspace"], role=15
    )
    agent.projects.add(extra)
    visible = next(
        row for row in people(team_env["workspace"].id, team_env["me"].id)
        if row["id"] == str(team_env["agent_user"].id)
    )
    assert str(extra.id) in visible["projects"]
    extra.deleted_at = timezone.now()
    extra.save(update_fields=["deleted_at"])
    remaining = next(
        row for row in people(team_env["workspace"].id, team_env["me"].id)
        if row["id"] == str(team_env["agent_user"].id)
    )
    assert remaining["projects"] == [str(team_env["project"].id)]


def test_stage_room_names_are_batched(team_env):
    workspace, project = team_env["workspace"], team_env["project"]
    module = Module.objects.create(project=project, name="Walking")
    for _ in range(5):
        issue = Issue.objects.create(project=project, name="Review", state=team_env["issue"].state)
        ModuleIssue.objects.create(issue=issue, project=project, module=module)
        Room.objects.create(workspace=workspace, project=project, issue=issue, kind="issue")
    with CaptureQueriesContext(connection) as queries:
        rooms = serialize_rooms(workspace.id, team_env["me"].pk, Room.objects.filter(workspace=workspace))
    assert sum(room["name"] == "Walking · Review" for room in rooms) == 5
    assert sum('FROM "module_issues"' in q["sql"] for q in queries) == 1
