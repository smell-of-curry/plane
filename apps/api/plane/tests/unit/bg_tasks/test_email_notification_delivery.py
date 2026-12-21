# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Email notification delivery: claim/send lifecycle, origin, opt-out, retries."""

from smtplib import SMTPException
from unittest import mock
from uuid import uuid4

import pytest
from celery.exceptions import Retry
from django.test import override_settings
from django.utils import timezone

from plane.bgtasks.email_notification_task import send_email_notification, stack_email_notification
from plane.db.models import (
    EmailNotificationLog,
    Issue,
    Project,
    ProjectMember,
    User,
    UserNotificationPreference,
    WorkspaceMember,
)

pytestmark = pytest.mark.unit

WEB_URL = "https://plane.example.com"
STALE_ORIGIN = "https://stale-origin.example"


def _activity(field="priority", old_value="low", new_value="high", new_identifier=None):
    return {
        "issue": {"id": "unused"},
        "issue_activity": {
            "id": str(uuid4()),
            "verb": "updated",
            "field": field,
            "actor": "unused",
            "new_value": new_value,
            "old_value": old_value,
            "old_identifier": None,
            "new_identifier": new_identifier,
            "activity_time": "2026-01-15T12:00:00.000000Z",
        },
    }


def _make_log(receiver, actor, issue, field="priority", **kwargs):
    return EmailNotificationLog.objects.create(
        receiver=receiver,
        triggered_by=actor,
        entity_identifier=issue.id,
        entity_name="issue",
        entity="issue",
        data=_activity(field=field),
        **kwargs,
    )


@pytest.fixture
def mail_env(db, workspace, create_user):
    project = Project.objects.create(name="Mail", identifier="MAIL", workspace=workspace, created_by=create_user)
    ProjectMember.objects.create(project=project, member=create_user, workspace=workspace, role=20)
    actor = User.objects.create(email="actor@plane.so", username="actor", display_name="actor-name")
    WorkspaceMember.objects.create(workspace=workspace, member=actor, role=15)
    ProjectMember.objects.create(project=project, member=actor, workspace=workspace, role=15)
    issue = Issue.objects.create(name="Notify me", project=project, workspace=workspace)
    return {
        "workspace": workspace,
        "project": project,
        "receiver": create_user,
        "actor": actor,
        "issue": issue,
    }


def _send(log, notification_data=None):
    send_email_notification(
        issue_id=log.entity_identifier,
        notification_data=notification_data or {str(log.triggered_by_id): [log.data]},
        receiver_id=log.receiver_id,
        email_notification_ids=[log.id],
    )


@pytest.mark.django_db
def test_stack_skips_historical_processed_unsent_rows(mail_env):
    historical = _make_log(
        mail_env["receiver"],
        mail_env["actor"],
        mail_env["issue"],
        processed_at=timezone.now(),
    )
    pending = _make_log(mail_env["receiver"], mail_env["actor"], mail_env["issue"])

    with mock.patch("plane.bgtasks.email_notification_task.send_email_notification.delay") as delay:
        stack_email_notification()

    dispatched = [item for call in delay.call_args_list for item in call.kwargs["email_notification_ids"]]
    assert pending.id in dispatched
    assert historical.id not in dispatched
    historical.refresh_from_db()
    pending.refresh_from_db()
    assert historical.processed_at is not None
    assert historical.sent_at is None
    assert pending.processed_at is not None


@pytest.mark.django_db
def test_stack_skips_already_sent_rows(mail_env):
    sent = _make_log(
        mail_env["receiver"],
        mail_env["actor"],
        mail_env["issue"],
        processed_at=timezone.now(),
        sent_at=timezone.now(),
    )

    with mock.patch("plane.bgtasks.email_notification_task.send_email_notification.delay") as delay:
        stack_email_notification()

    assert delay.call_count == 0
    sent.refresh_from_db()
    assert sent.sent_at is not None


@pytest.mark.django_db
def test_second_stack_does_not_redispatch_claimed_rows(mail_env):
    log = _make_log(mail_env["receiver"], mail_env["actor"], mail_env["issue"])

    with mock.patch("plane.bgtasks.email_notification_task.send_email_notification.delay") as delay:
        stack_email_notification()
        first = delay.call_count
        stack_email_notification()

    assert first == 1
    assert delay.call_count == 1
    log.refresh_from_db()
    assert log.processed_at is not None
    assert log.sent_at is None


@pytest.mark.django_db
@override_settings(WEB_URL=WEB_URL)
def test_successful_send_sets_sent_at_and_uses_web_url(mail_env):
    log = _make_log(mail_env["receiver"], mail_env["actor"], mail_env["issue"])
    log.processed_at = timezone.now()
    log.save(update_fields=["processed_at"])

    captured = {}

    def fake_render(template, context):
        captured["context"] = context
        return "<html>ok</html>"

    with (
        mock.patch("plane.bgtasks.email_notification_task.acquire_lock", return_value=True),
        mock.patch("plane.bgtasks.email_notification_task.release_lock"),
        mock.patch(
            "plane.bgtasks.email_notification_task.redis_instance",
            return_value=mock.Mock(get=mock.Mock(return_value=STALE_ORIGIN.encode())),
        ),
        mock.patch(
            "plane.bgtasks.email_notification_task.get_email_configuration",
            return_value=("localhost", "user", "pass", "25", "0", "0", "noreply@plane.so"),
        ),
        mock.patch("plane.bgtasks.email_notification_task.get_connection"),
        mock.patch("plane.bgtasks.email_notification_task.render_to_string", side_effect=fake_render),
        mock.patch("plane.bgtasks.email_notification_task.EmailMultiAlternatives") as mail_cls,
    ):
        mail_cls.return_value.send.return_value = 1
        _send(log)

    log.refresh_from_db()
    assert log.sent_at is not None
    assert WEB_URL in captured["context"]["issue_url"]
    assert STALE_ORIGIN not in captured["context"]["issue_url"]
    mail_cls.return_value.send.assert_called_once()


@pytest.mark.django_db
@override_settings(WEB_URL=WEB_URL)
def test_send_succeeds_when_cached_origin_missing(mail_env):
    log = _make_log(mail_env["receiver"], mail_env["actor"], mail_env["issue"])
    log.processed_at = timezone.now()
    log.save(update_fields=["processed_at"])

    with (
        mock.patch("plane.bgtasks.email_notification_task.acquire_lock", return_value=True),
        mock.patch("plane.bgtasks.email_notification_task.release_lock"),
        mock.patch(
            "plane.bgtasks.email_notification_task.redis_instance",
            return_value=mock.Mock(get=mock.Mock(return_value=None)),
        ),
        mock.patch(
            "plane.bgtasks.email_notification_task.get_email_configuration",
            return_value=("localhost", "user", "pass", "25", "0", "0", "noreply@plane.so"),
        ),
        mock.patch("plane.bgtasks.email_notification_task.get_connection"),
        mock.patch("plane.bgtasks.email_notification_task.render_to_string", return_value="<html>ok</html>"),
        mock.patch("plane.bgtasks.email_notification_task.EmailMultiAlternatives") as mail_cls,
    ):
        mail_cls.return_value.send.return_value = 1
        _send(log)

    log.refresh_from_db()
    assert log.sent_at is not None
    mail_cls.return_value.send.assert_called_once()


@pytest.mark.django_db
@override_settings(WEB_URL=WEB_URL)
def test_opt_out_at_send_time_skips_email(mail_env):
    UserNotificationPreference.objects.filter(user=mail_env["receiver"]).update(property_change=False)
    log = _make_log(mail_env["receiver"], mail_env["actor"], mail_env["issue"], field="priority")
    log.processed_at = timezone.now()
    log.save(update_fields=["processed_at"])

    with (
        mock.patch("plane.bgtasks.email_notification_task.acquire_lock", return_value=True),
        mock.patch("plane.bgtasks.email_notification_task.release_lock"),
        mock.patch("plane.bgtasks.email_notification_task.EmailMultiAlternatives") as mail_cls,
    ):
        _send(log)

    log.refresh_from_db()
    mail_cls.assert_not_called()
    assert log.sent_at is None
    assert log.processed_at is not None


@pytest.mark.django_db
@override_settings(WEB_URL=WEB_URL)
def test_inactive_project_member_does_not_receive_email(mail_env):
    ProjectMember.objects.filter(project=mail_env["project"], member=mail_env["receiver"]).update(is_active=False)
    log = _make_log(mail_env["receiver"], mail_env["actor"], mail_env["issue"])
    log.processed_at = timezone.now()
    log.save(update_fields=["processed_at"])

    with (
        mock.patch("plane.bgtasks.email_notification_task.acquire_lock", return_value=True),
        mock.patch("plane.bgtasks.email_notification_task.release_lock"),
        mock.patch("plane.bgtasks.email_notification_task.EmailMultiAlternatives") as mail_cls,
    ):
        _send(log)

    log.refresh_from_db()
    mail_cls.assert_not_called()
    assert log.sent_at is None
    assert log.processed_at is not None


@pytest.mark.django_db
@override_settings(WEB_URL=WEB_URL)
def test_already_sent_log_is_not_emailed_again(mail_env):
    log = _make_log(
        mail_env["receiver"],
        mail_env["actor"],
        mail_env["issue"],
        processed_at=timezone.now(),
        sent_at=timezone.now(),
    )

    with (
        mock.patch("plane.bgtasks.email_notification_task.acquire_lock", return_value=True),
        mock.patch("plane.bgtasks.email_notification_task.release_lock"),
        mock.patch("plane.bgtasks.email_notification_task.EmailMultiAlternatives") as mail_cls,
    ):
        _send(log)

    mail_cls.assert_not_called()


@pytest.mark.django_db
@override_settings(WEB_URL=WEB_URL)
def test_transient_smtp_failure_retries_then_unclaims(mail_env):
    log = _make_log(mail_env["receiver"], mail_env["actor"], mail_env["issue"])
    log.processed_at = timezone.now()
    log.save(update_fields=["processed_at"])

    with (
        mock.patch("plane.bgtasks.email_notification_task.acquire_lock", return_value=True),
        mock.patch("plane.bgtasks.email_notification_task.release_lock"),
        mock.patch(
            "plane.bgtasks.email_notification_task.get_email_configuration",
            return_value=("localhost", "user", "pass", "25", "0", "0", "noreply@plane.so"),
        ),
        mock.patch("plane.bgtasks.email_notification_task.get_connection"),
        mock.patch("plane.bgtasks.email_notification_task.render_to_string", return_value="<html>ok</html>"),
        mock.patch("plane.bgtasks.email_notification_task.EmailMultiAlternatives") as mail_cls,
        mock.patch.object(send_email_notification, "retry", side_effect=Retry()),
    ):
        mail_cls.return_value.send.side_effect = SMTPException("temporary failure")
        with pytest.raises(Retry):
            _send(log)

    log.refresh_from_db()
    assert log.sent_at is None
    assert log.processed_at is not None


@pytest.mark.django_db
@override_settings(WEB_URL=WEB_URL)
def test_exhausted_smtp_retries_unclaim_for_later_stack(mail_env):
    log = _make_log(mail_env["receiver"], mail_env["actor"], mail_env["issue"])
    log.processed_at = timezone.now()
    log.save(update_fields=["processed_at"])

    from celery.exceptions import MaxRetriesExceededError

    with (
        mock.patch("plane.bgtasks.email_notification_task.acquire_lock", return_value=True),
        mock.patch("plane.bgtasks.email_notification_task.release_lock"),
        mock.patch(
            "plane.bgtasks.email_notification_task.get_email_configuration",
            return_value=("localhost", "user", "pass", "25", "0", "0", "noreply@plane.so"),
        ),
        mock.patch("plane.bgtasks.email_notification_task.get_connection"),
        mock.patch("plane.bgtasks.email_notification_task.render_to_string", return_value="<html>ok</html>"),
        mock.patch("plane.bgtasks.email_notification_task.EmailMultiAlternatives") as mail_cls,
        mock.patch.object(send_email_notification, "retry", side_effect=MaxRetriesExceededError()),
    ):
        mail_cls.return_value.send.side_effect = SMTPException("still down")
        _send(log)

    log.refresh_from_db()
    assert log.sent_at is None
    assert log.processed_at is None
