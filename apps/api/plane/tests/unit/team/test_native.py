# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Native Plane notification catch-up into Team alerts."""

from datetime import timedelta
from unittest import mock

import pytest
from django.utils import timezone

from plane.db.models import Issue, Notification, Project, ProjectMember, User, WorkspaceMember
from plane.team.delivery import notify
from plane.team.models import Alert
from plane.team.native import mark_seen, sweep

pytestmark = pytest.mark.unit

SINCE = "2026-01-01T00:00:00Z"


def _user(email, **kwargs):
    return User.objects.create(email=email, username=email.split("@")[0], display_name=email.split("@")[0], **kwargs)


def _stamp(value):
    Notification.objects.filter(pk=value.pk).update(created_at=value._created)
    value.refresh_from_db()
    return value


@pytest.fixture
def native_env(db, workspace, create_user, monkeypatch):
    monkeypatch.setenv("TEAM_NATIVE_SINCE", SINCE)
    monkeypatch.setenv("TEAM_DELIVERY", "off")
    recipient = _user("recipient@plane.so")
    WorkspaceMember.objects.create(workspace=workspace, member=recipient, role=15)
    guest = _user("guest@plane.so")
    WorkspaceMember.objects.create(workspace=workspace, member=guest, role=5)
    outsider = _user("outsider@plane.so")
    WorkspaceMember.objects.create(workspace=workspace, member=outsider, role=15)
    bot = _user("bot@plane.so", is_bot=True)
    WorkspaceMember.objects.create(workspace=workspace, member=bot, role=15)
    project = Project.objects.create(name="Team", identifier="TEAM", workspace=workspace, created_by=create_user)
    hidden = Project.objects.create(name="Hidden", identifier="HID", workspace=workspace, created_by=create_user)
    private = Project.objects.create(name="Private", identifier="PRIV", workspace=workspace, created_by=create_user)
    for member, role in ((create_user, 20), (recipient, 15), (bot, 15)):
        ProjectMember.objects.create(project=project, member=member, workspace=workspace, role=role)
        ProjectMember.objects.create(project=private, member=member, workspace=workspace, role=role)
    ProjectMember.objects.create(project=hidden, member=create_user, workspace=workspace, role=20)
    ProjectMember.objects.create(project=hidden, member=outsider, workspace=workspace, role=15)
    issue = Issue.objects.create(name="Notify item", project=project, workspace=workspace, created_by=create_user)
    review = Issue.objects.create(name="Review", project=project, workspace=workspace, created_by=create_user)
    hidden_issue = Issue.objects.create(name="Hidden item", project=hidden, workspace=workspace, created_by=create_user)
    private_issue = Issue.objects.create(
        name="Private item", project=private, workspace=workspace, created_by=create_user
    )
    return {
        "workspace": workspace,
        "actor": create_user,
        "recipient": recipient,
        "guest": guest,
        "outsider": outsider,
        "bot": bot,
        "project": project,
        "hidden": hidden,
        "private": private,
        "issue": issue,
        "review": review,
        "hidden_issue": hidden_issue,
        "private_issue": private_issue,
    }


def _notification(env, **kwargs):
    created = kwargs.pop("created_at", timezone.now())
    issue = kwargs.pop("issue", env["issue"])
    payload = {
        "workspace": env["workspace"],
        "project": issue.project,
        "data": {
            "issue": {"id": str(issue.id), "name": issue.name},
            "issue_activity": {
                "field": "assignees",
                "actor": str(env["actor"].id),
                "new_identifier": str(kwargs.get("receiver", env["recipient"]).id),
            },
        },
        "entity_identifier": issue.id,
        "entity_name": "issue",
        "title": "added assignee ",
        "sender": "in_app:issue_activities:assigned",
        "triggered_by": env["actor"],
        "receiver": env["recipient"],
    }
    payload.update(kwargs)
    notification = Notification.objects.create(**payload)
    notification._created = created
    return _stamp(notification)


def _mention(env, **kwargs):
    payload = {
        "sender": "in_app:issue_activities:mentioned",
        "title": "",
        "data": {
            "issue": {"id": str(env["issue"].id), "name": env["issue"].name},
            "issue_activity": {"field": "comment", "actor": str(env["actor"].id)},
        },
    }
    payload.update(kwargs)
    return _notification(env, **payload)


def _alert_for(notification):
    return Alert.objects.filter(key=f"native:{notification.id}").first()


@pytest.mark.django_db
def test_missing_cutoff_never_touches_old_notifications(native_env, monkeypatch):
    monkeypatch.delenv("TEAM_NATIVE_SINCE", raising=False)
    notification = _notification(native_env)
    with mock.patch("plane.team.native.refresh"):
        assert sweep() == 0
    assert Alert.objects.count() == 0
    notification.refresh_from_db()
    assert notification.read_at is None


@pytest.mark.django_db
def test_naive_or_non_utc_cutoff_is_noop(native_env, monkeypatch):
    _notification(native_env)
    monkeypatch.setenv("TEAM_NATIVE_SINCE", "2026-01-01T00:00:00")
    assert sweep() == 0
    monkeypatch.setenv("TEAM_NATIVE_SINCE", "2026-01-01T00:00:00+05:00")
    assert sweep() == 0
    assert Alert.objects.count() == 0


@pytest.mark.django_db
def test_notifications_before_cutoff_are_ignored(native_env):
    _notification(native_env, created_at=timezone.now() - timedelta(days=400))
    with mock.patch("plane.team.native.refresh"):
        sweep()
    assert Alert.objects.count() == 0


@pytest.mark.django_db
def test_assignment_mention_and_review_create_native_alerts_without_email(native_env):
    assignment = _notification(native_env)
    mention = _mention(native_env)
    review = _notification(native_env, issue=native_env["review"])
    with mock.patch("plane.team.native.refresh"), mock.patch("plane.team.delivery.refresh"):
        created = sweep()
    assert created == 3
    assigned_alert = _alert_for(assignment)
    mention_alert = _alert_for(mention)
    review_alert = _alert_for(review)
    assert assigned_alert.kind == "assignment"
    assert mention_alert.kind == "mention"
    assert review_alert.kind == "review"
    assert assigned_alert.key == f"native:{assignment.id}"
    for alert in (assigned_alert, mention_alert, review_alert):
        assert alert.email_status == "skipped"
        assert alert.push_status == "queued"
        assert alert.recipient_id == native_env["recipient"].id
        assert alert.issue_id in {native_env["issue"].id, native_env["review"].id}


@pytest.mark.django_db
def test_duplicate_sweep_does_not_create_second_alert(native_env):
    notification = _notification(native_env)
    with mock.patch("plane.team.native.refresh"), mock.patch("plane.team.delivery.refresh"):
        sweep()
        sweep()
    assert Alert.objects.filter(key=f"native:{notification.id}").count() == 1


@pytest.mark.django_db
def test_state_change_on_assigned_issue_is_not_bridged(native_env):
    _notification(
        native_env,
        data={
            "issue": {"id": str(native_env["issue"].id), "name": native_env["issue"].name},
            "issue_activity": {"field": "state", "actor": str(native_env["actor"].id)},
        },
        title="updated the state to",
    )
    with mock.patch("plane.team.native.refresh"):
        sweep()
    assert Alert.objects.count() == 0


@pytest.mark.django_db
def test_skip_bots_guests_hidden_and_private_projects(native_env, monkeypatch):
    monkeypatch.setenv("TEAM_PRIVATE_PROJECTS", str(native_env["private"].id))
    _notification(native_env, receiver=native_env["bot"])
    _notification(
        native_env,
        receiver=native_env["guest"],
        data={
            "issue": {"id": str(native_env["issue"].id), "name": native_env["issue"].name},
            "issue_activity": {
                "field": "assignees",
                "actor": str(native_env["actor"].id),
                "new_identifier": str(native_env["guest"].id),
            },
        },
    )
    _notification(
        native_env,
        receiver=native_env["recipient"],
        issue=native_env["hidden_issue"],
        project=native_env["hidden"],
        data={
            "issue": {"id": str(native_env["hidden_issue"].id), "name": native_env["hidden_issue"].name},
            "issue_activity": {
                "field": "assignees",
                "actor": str(native_env["actor"].id),
                "new_identifier": str(native_env["recipient"].id),
            },
        },
    )
    _notification(
        native_env,
        issue=native_env["private_issue"],
        project=native_env["private"],
        data={
            "issue": {"id": str(native_env["private_issue"].id), "name": native_env["private_issue"].name},
            "issue_activity": {
                "field": "assignees",
                "actor": str(native_env["actor"].id),
                "new_identifier": str(native_env["recipient"].id),
            },
        },
    )
    with mock.patch("plane.team.native.refresh"), mock.patch("plane.team.delivery.refresh"):
        sweep()
    assert Alert.objects.count() == 0


@pytest.mark.django_db
def test_actor_without_project_visibility_is_rejected(native_env):
    stranger = _user("stranger@plane.so")
    WorkspaceMember.objects.create(workspace=native_env["workspace"], member=stranger, role=15)
    _notification(native_env, triggered_by=stranger)
    with mock.patch("plane.team.native.refresh"):
        sweep()
    assert Alert.objects.count() == 0


@pytest.mark.django_db
def test_notify_gate_blocks_inactive_recipient(native_env):
    notification = _notification(native_env)
    WorkspaceMember.objects.filter(workspace=native_env["workspace"], member=native_env["recipient"]).update(
        is_active=False
    )
    with mock.patch("plane.team.native.refresh"), mock.patch("plane.team.delivery.refresh"):
        sweep()
    assert _alert_for(notification) is None


@pytest.mark.django_db
def test_bounded_window_skips_stale_unread_but_syncs_linked_reads(native_env):
    stale = _notification(native_env, created_at=timezone.now() - timedelta(hours=30))
    linked = _notification(native_env, created_at=timezone.now() - timedelta(hours=30))
    alert = Alert.objects.create(
        workspace=native_env["workspace"],
        recipient=native_env["recipient"],
        project=native_env["project"],
        issue=native_env["issue"],
        kind="assignment",
        text="linked",
        key=f"native:{linked.id}",
        email_status="skipped",
    )
    Alert.objects.filter(pk=alert.pk).update(created_at=timezone.now() - timedelta(hours=30))
    Notification.objects.filter(pk=linked.pk).update(read_at=timezone.now())
    with mock.patch("plane.team.native.refresh"):
        sweep()
    assert _alert_for(stale) is None
    alert.refresh_from_db()
    assert alert.read_at is not None


@pytest.mark.django_db
def test_read_markers_advance_both_ways_and_never_reopen(native_env):
    plane_read = _notification(native_env)
    team_read = _mention(native_env)
    with mock.patch("plane.team.native.refresh"), mock.patch("plane.team.delivery.refresh"):
        sweep()
    Notification.objects.filter(pk=plane_read.pk).update(read_at=timezone.now())
    alert = _alert_for(team_read)
    Alert.objects.filter(pk=alert.pk).update(read_at=timezone.now())
    with mock.patch("plane.team.native.refresh"):
        sweep()
    plane_alert = _alert_for(plane_read)
    plane_alert.refresh_from_db()
    team_read.refresh_from_db()
    assert plane_alert.read_at is not None
    assert team_read.read_at is not None
    Notification.objects.filter(pk=plane_read.pk).update(read_at=None)
    with mock.patch("plane.team.native.refresh"):
        sweep()
    plane_alert.refresh_from_db()
    plane_read.refresh_from_db()
    assert plane_alert.read_at is not None
    assert plane_read.read_at is not None


@pytest.mark.django_db
def test_mark_seen_updates_linked_alert_immediately(native_env):
    notification = _notification(native_env)
    with mock.patch("plane.team.native.refresh"), mock.patch("plane.team.delivery.refresh"):
        sweep()
    Notification.objects.filter(pk=notification.pk).update(read_at=timezone.now())
    notification.refresh_from_db()
    with mock.patch("plane.team.native.refresh") as refresh:
        assert mark_seen(notification) is True
    alert = _alert_for(notification)
    assert alert.read_at is not None
    refresh.assert_called()


@pytest.mark.django_db
def test_mark_seen_from_alert_marks_plane_notification(native_env):
    notification = _mention(native_env)
    with mock.patch("plane.team.native.refresh"), mock.patch("plane.team.delivery.refresh"):
        sweep()
    alert = _alert_for(notification)
    Alert.objects.filter(pk=alert.pk).update(read_at=timezone.now())
    alert.refresh_from_db()
    with mock.patch("plane.team.native.refresh"):
        assert mark_seen(alert) is True
    notification.refresh_from_db()
    assert notification.read_at is not None


@pytest.mark.django_db
def test_mark_seen_ignores_pre_cutoff_and_missing_cutoff(native_env, monkeypatch):
    notification = _notification(native_env, created_at=timezone.now() - timedelta(days=400))
    Alert.objects.create(
        workspace=native_env["workspace"],
        recipient=native_env["recipient"],
        project=native_env["project"],
        issue=native_env["issue"],
        kind="assignment",
        text="old",
        key=f"native:{notification.id}",
    )
    Notification.objects.filter(pk=notification.pk).update(read_at=timezone.now())
    notification.refresh_from_db()
    assert mark_seen(notification) is False
    monkeypatch.delenv("TEAM_NATIVE_SINCE", raising=False)
    fresh = _notification(native_env)
    assert mark_seen(fresh) is False
    assert _alert_for(fresh) is None


@pytest.mark.django_db
def test_already_read_notification_is_not_bridged(native_env):
    notification = _notification(native_env)
    Notification.objects.filter(pk=notification.pk).update(read_at=timezone.now())
    with mock.patch("plane.team.native.refresh"):
        sweep()
    assert _alert_for(notification) is None


@pytest.mark.django_db
def test_notify_is_used_for_alert_creation(native_env):
    notification = _notification(native_env)
    with mock.patch("plane.team.native.notify", wraps=notify) as wrapped:
        with mock.patch("plane.team.native.refresh"), mock.patch("plane.team.delivery.refresh"):
            sweep()
    wrapped.assert_called()
    assert wrapped.call_args[0][6] == f"native:{notification.id}"
