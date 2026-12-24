# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Team alert delivery: idempotency, scope, suppression, retry, privacy."""

from datetime import timedelta
from unittest import mock
from uuid import uuid4

import pytest
from django.test import override_settings
from django.utils import timezone

from plane.db.models import Issue, Project, ProjectMember, User, WorkspaceMember
from plane.team.delivery import _deliver_digests, deliver_pending, notify
from plane.team.models import Alert, Device, Message, Participant, Profile, Room

pytestmark = pytest.mark.unit

WEB_URL = "https://plane.example.com"
SECRET_TEXT = "raw-secret-message-body-xyz"
MAIL = ("localhost", "user", "pass", "25", "0", "0", "noreply@plane.so")


def _user(email):
    return User.objects.create(email=email, username=email.split("@")[0], display_name=email.split("@")[0])


@pytest.fixture
def team_env(db, workspace, create_user, monkeypatch):
    monkeypatch.setenv("TEAM_DELIVERY", "on")
    recipient = _user("recipient@plane.so")
    WorkspaceMember.objects.create(workspace=workspace, member=recipient, role=15)
    guest = _user("guest@plane.so")
    WorkspaceMember.objects.create(workspace=workspace, member=guest, role=5)
    outsider = _user("outsider@plane.so")
    WorkspaceMember.objects.create(workspace=workspace, member=outsider, role=15)
    project = Project.objects.create(name="Team", identifier="TEAM", workspace=workspace, created_by=create_user)
    ProjectMember.objects.create(project=project, member=create_user, workspace=workspace, role=20)
    ProjectMember.objects.create(project=project, member=recipient, workspace=workspace, role=15)
    hidden = Project.objects.create(name="Hidden", identifier="HID", workspace=workspace, created_by=create_user)
    ProjectMember.objects.create(project=hidden, member=create_user, workspace=workspace, role=20)
    issue = Issue.objects.create(name="Notify item", project=project, workspace=workspace)
    hidden_issue = Issue.objects.create(name="Hidden item", project=hidden, workspace=workspace)
    profile = Profile.objects.create(workspace=workspace, user=recipient, timezone="UTC", preferences={})
    room = Room.objects.create(workspace=workspace, kind="direct", name="Direct", identity=f"direct:{recipient.id}")
    Participant.objects.create(room=room, user=create_user)
    Participant.objects.create(room=room, user=recipient)
    message = Message.objects.create(room=room, author=create_user, text=SECRET_TEXT)
    Device.objects.create(profile=profile, token="ExponentPushToken[recipient]")
    return {
        "workspace": workspace,
        "actor": create_user,
        "recipient": recipient,
        "guest": guest,
        "outsider": outsider,
        "project": project,
        "hidden": hidden,
        "issue": issue,
        "hidden_issue": hidden_issue,
        "profile": profile,
        "room": room,
        "message": message,
    }


def _notify(env, **kwargs):
    payload = {
        "workspace_id": env["workspace"].id,
        "project_id": None,
        "recipient_id": env["recipient"].id,
        "kind": "mention",
        "text": SECRET_TEXT,
        "issue_id": None,
        "key": f"mention:{env['message'].id}",
        "message": env["message"],
    }
    payload.update(kwargs)
    return notify(**payload)


def _redis(online=False, lock=True):
    client = mock.Mock()
    store = {}

    def _get(key):
        if str(key).startswith("team:online:") and online:
            return b"1"
        return store.get(key)

    def _set(key, value, nx=False, ex=None):
        if nx and key in store:
            return False
        if key == "team:delivery:lock" and not lock:
            return False
        store[key] = value
        return True

    def _delete(key):
        store.pop(key, None)
        return 1

    client.get.side_effect = _get
    client.set.side_effect = _set
    client.delete.side_effect = _delete
    client._store = store
    return client


def _expo_ok():
    response = mock.Mock()
    response.content = b"{}"
    response.raise_for_status.return_value = None
    response.json.return_value = {"data": [{"status": "ok", "id": "ticket-1"}]}
    return response


def _deliver(redis_client=None, expo=None, mail_send=None):
    redis_client = redis_client or _redis()
    expo = expo or mock.Mock(return_value=_expo_ok())
    patches = [
        mock.patch("plane.team.delivery.redis_instance", return_value=redis_client),
        mock.patch("plane.team.delivery.requests.post", expo),
        mock.patch("plane.team.delivery.get_email_configuration", return_value=MAIL),
        mock.patch("plane.team.delivery.get_connection"),
        mock.patch("plane.team.delivery.EmailMultiAlternatives"),
        mock.patch("plane.team.delivery.refresh"),
    ]
    started = [item.start() for item in patches]
    mail_cls = started[4]
    mail_cls.return_value.send = mail_send or mock.Mock(return_value=1)
    return patches, started, redis_client, expo, mail_cls


def _stop(patches):
    for item in patches:
        item.stop()


@pytest.mark.django_db
def test_notify_is_idempotent_and_signals_refresh(team_env):
    patches, _, _, _, _ = _deliver()
    try:
        first = _notify(team_env)
        second = _notify(team_env)
    finally:
        _stop(patches)
    assert first is not None
    assert second.id == first.id
    assert Alert.objects.filter(recipient=team_env["recipient"]).count() == 1


@pytest.mark.django_db(transaction=True)
def test_notify_refresh_runs_on_commit(team_env):
    with (
        mock.patch("plane.team.delivery.refresh") as refresh,
        mock.patch("plane.team.delivery._deliver_alert"),
        mock.patch.dict("os.environ", {"TEAM_DELIVERY": "off"}),
    ):
        alert = _notify(team_env)
    assert alert is not None
    refresh.assert_called_once_with(team_env["workspace"].id, [team_env["recipient"].id])


@pytest.mark.django_db
def test_notify_excludes_guest_and_hidden_project(team_env):
    assert _notify(team_env, recipient_id=team_env["guest"].id, key="guest") is None
    assert (
        _notify(
            team_env,
            project_id=team_env["hidden"].id,
            issue_id=team_env["hidden_issue"].id,
            kind="assignment",
            key="hidden",
            message=None,
        )
        is None
    )


@pytest.mark.django_db
@override_settings(WEB_URL=WEB_URL)
def test_push_when_away_omits_raw_text_and_uses_device_token(team_env):
    team_env["profile"].devices = ["ExponentPushToken[from-profile-devices]"]
    team_env["profile"].save(update_fields=["devices"])
    alert = _notify(team_env)
    patches, _, _, expo, mail_cls = _deliver()
    try:
        deliver_pending()
    finally:
        _stop(patches)
    alert.refresh_from_db()
    assert alert.push_status == "sent"
    expo.assert_called_once()
    payload = expo.call_args.kwargs["json"]
    blob = str(payload)
    assert SECRET_TEXT not in blob
    assert "ExponentPushToken[recipient]" in blob
    assert "ExponentPushToken[from-profile-devices]" not in blob
    data = payload[0]["data"]
    assert data["slug"] == team_env["workspace"].slug
    assert data["room_id"] == str(team_env["room"].id)
    assert data["message_id"] == team_env["message"].id
    mail_cls.return_value.send.assert_not_called()


@pytest.mark.django_db
def test_online_recipient_skips_immediate_push(team_env):
    alert = _notify(team_env)
    patches, _, _, expo, _ = _deliver(redis_client=_redis(online=True))
    try:
        deliver_pending()
    finally:
        _stop(patches)
    alert.refresh_from_db()
    assert alert.push_status == "queued"
    expo.assert_not_called()


@pytest.mark.django_db
def test_read_on_any_device_suppresses_delivery(team_env):
    alert = _notify(team_env)
    Participant.objects.filter(room=team_env["room"], user=team_env["recipient"]).update(read=team_env["message"].id)
    patches, _, _, expo, mail_cls = _deliver()
    try:
        deliver_pending()
    finally:
        _stop(patches)
    alert.refresh_from_db()
    assert alert.push_status == "skipped"
    assert alert.email_status == "skipped"
    expo.assert_not_called()
    mail_cls.return_value.send.assert_not_called()


@pytest.mark.django_db
def test_muted_room_suppresses_delivery(team_env):
    alert = _notify(team_env)
    Participant.objects.filter(room=team_env["room"], user=team_env["recipient"]).update(muted=True)
    patches, _, _, expo, _ = _deliver()
    try:
        deliver_pending()
    finally:
        _stop(patches)
    alert.refresh_from_db()
    assert alert.push_status == "skipped"
    expo.assert_not_called()


@pytest.mark.django_db
def test_opt_out_skips_channels(team_env):
    team_env["profile"].preferences = {"email": False, "push": False, "digest": False}
    team_env["profile"].save(update_fields=["preferences"])
    alert = _notify(team_env)
    patches, _, _, expo, mail_cls = _deliver()
    try:
        deliver_pending()
    finally:
        _stop(patches)
    alert.refresh_from_db()
    assert alert.push_status == "skipped"
    assert alert.email_status == "skipped"
    expo.assert_not_called()
    mail_cls.return_value.send.assert_not_called()


@pytest.mark.django_db
def test_revoked_access_suppresses_delivery(team_env):
    alert = _notify(team_env)
    WorkspaceMember.objects.filter(workspace=team_env["workspace"], member=team_env["recipient"]).update(
        is_active=False
    )
    patches, _, _, expo, _ = _deliver()
    try:
        deliver_pending()
    finally:
        _stop(patches)
    alert.refresh_from_db()
    assert alert.push_status == "skipped"
    expo.assert_not_called()


@pytest.mark.django_db
def test_quiet_hours_defer_in_profile_timezone(team_env):
    team_env["profile"].timezone = "America/New_York"
    team_env["profile"].preferences = {"quiet_start": "22:00", "quiet_end": "07:00"}
    team_env["profile"].save(update_fields=["timezone", "preferences"])
    alert = _notify(team_env)
    frozen = timezone.now().replace(hour=4, minute=0, second=0, microsecond=0)
    Alert.objects.filter(pk=alert.id).update(due=frozen)
    patches, _, _, expo, _ = _deliver()
    try:
        with mock.patch("plane.team.delivery.timezone.now", return_value=frozen):
            deliver_pending()
    finally:
        _stop(patches)
    alert.refresh_from_db()
    expo.assert_not_called()
    assert alert.push_status == "queued"
    assert alert.due > frozen


@pytest.mark.django_db
@override_settings(WEB_URL=WEB_URL)
def test_email_waits_for_unread_delay_and_hides_raw_text(team_env):
    alert = _notify(team_env, kind="question", key="question:1")
    patches, _, _, expo, mail_cls = _deliver(redis_client=_redis(online=True))
    try:
        deliver_pending()
        mail_cls.return_value.send.assert_not_called()
        Alert.objects.filter(pk=alert.id).update(created_at=timezone.now() - timedelta(minutes=11), due=timezone.now())
        deliver_pending()
    finally:
        _stop(patches)
    alert.refresh_from_db()
    assert alert.email_status == "sent"
    mail_cls.assert_called()
    kwargs = mail_cls.call_args.kwargs
    assert SECRET_TEXT not in kwargs["subject"]
    assert SECRET_TEXT not in kwargs["body"]
    room_link = f"/{team_env['workspace'].slug}/people/{team_env['room'].id}/?message={team_env['message'].id}"
    assert room_link in kwargs["body"]
    expo.assert_not_called()


@pytest.mark.django_db
def test_mention_email_waits_fifteen_minutes(team_env):
    alert = _notify(team_env)
    patches, _, _, _, mail_cls = _deliver(redis_client=_redis(online=True))
    try:
        Alert.objects.filter(pk=alert.id).update(created_at=timezone.now() - timedelta(minutes=11), due=timezone.now())
        deliver_pending()
        mail_cls.return_value.send.assert_not_called()
        Alert.objects.filter(pk=alert.id).update(created_at=timezone.now() - timedelta(minutes=16), due=timezone.now())
        deliver_pending()
    finally:
        _stop(patches)
    mail_cls.return_value.send.assert_called()


@pytest.mark.django_db
@override_settings(WEB_URL=WEB_URL)
def test_assignment_uses_issue_deep_link(team_env):
    alert = _notify(
        team_env,
        project_id=team_env["project"].id,
        issue_id=team_env["issue"].id,
        kind="assignment",
        key="assignment:1",
        message=None,
    )
    patches, _, _, expo, _ = _deliver()
    try:
        deliver_pending()
    finally:
        _stop(patches)
    data = expo.call_args.kwargs["json"][0]["data"]
    assert data["project_id"] == str(team_env["project"].id)
    assert data["issue_id"] == str(team_env["issue"].id)
    alert.refresh_from_db()
    assert alert.push_status == "sent"


@pytest.mark.django_db
def test_push_retry_then_fail_without_logging_text(team_env, caplog):
    alert = _notify(team_env)
    boom = mock.Mock(side_effect=OSError("smtp-or-network"))
    patches, _, _, _, _ = _deliver(expo=boom)
    try:
        deliver_pending()
        alert.refresh_from_db()
        assert alert.push_status == "queued"
        assert alert.attempts == 1
        Alert.objects.filter(pk=alert.id).update(attempts=7, due=timezone.now(), push_status="queued")
        deliver_pending()
    finally:
        _stop(patches)
    alert.refresh_from_db()
    assert alert.push_status == "failed"
    assert SECRET_TEXT not in caplog.text
    assert "OSError" in caplog.text


@pytest.mark.django_db
def test_crashed_worker_with_receipt_does_not_resend(team_env):
    alert = _notify(team_env)
    Alert.objects.filter(pk=alert.id).update(
        push_status="sending",
        updated_at=timezone.now() - timedelta(seconds=120),
        receipt={"push": {"tickets": [{"status": "ok", "id": "ticket-1"}]}},
        due=timezone.now(),
    )
    patches, _, _, expo, _ = _deliver()
    try:
        deliver_pending()
    finally:
        _stop(patches)
    alert.refresh_from_db()
    assert alert.push_status == "sent"
    expo.assert_not_called()


@pytest.mark.django_db
def test_fresh_send_claim_is_not_repeated_when_batch_lock_expires(team_env):
    alert = _notify(team_env)
    Alert.objects.filter(pk=alert.pk).update(
        push_status="skipped",
        email_status="sending",
        created_at=timezone.now() - timedelta(hours=1),
        updated_at=timezone.now(),
        due=timezone.now(),
    )
    patches, _, _, _, mail_cls = _deliver()
    try:
        deliver_pending()
    finally:
        _stop(patches)
    mail_cls.return_value.send.assert_not_called()
    alert.refresh_from_db()
    assert alert.email_status == "sending"


@pytest.mark.django_db
def test_duplicate_worker_lock_skips_second_run(team_env):
    _notify(team_env)
    patches, _, _, expo, _ = _deliver(redis_client=_redis(lock=False))
    try:
        assert deliver_pending() == 0
    finally:
        _stop(patches)
    expo.assert_not_called()


@pytest.mark.django_db
def test_delivery_gate_off_and_allowlist(team_env, monkeypatch):
    alert = _notify(team_env)
    monkeypatch.setenv("TEAM_DELIVERY", "off")
    patches, _, _, expo, _ = _deliver()
    try:
        deliver_pending()
    finally:
        _stop(patches)
    alert.refresh_from_db()
    assert alert.push_status == "queued"
    expo.assert_not_called()

    monkeypatch.setenv("TEAM_DELIVERY", str(uuid4()))
    patches, _, _, expo, _ = _deliver()
    try:
        deliver_pending()
    finally:
        _stop(patches)
    expo.assert_not_called()

    monkeypatch.setenv("TEAM_DELIVERY", str(team_env["recipient"].id))
    patches, _, _, expo, _ = _deliver()
    try:
        deliver_pending()
    finally:
        _stop(patches)
    expo.assert_called()


@pytest.mark.django_db
@override_settings(WEB_URL=WEB_URL)
def test_daily_digest_sends_once_without_raw_text(team_env):
    team_env["profile"].preferences = {"email": True, "push": False, "digest": True}
    team_env["profile"].save(update_fields=["preferences"])
    alert = _notify(team_env)
    frozen = timezone.now()
    if frozen.hour < 8:
        frozen = frozen.replace(hour=9, minute=0, second=0, microsecond=0)
    Alert.objects.filter(pk=alert.id).update(
        created_at=frozen - timedelta(minutes=16),
        due=frozen,
        push_status="skipped",
    )
    patches, _, _, _, mail_cls = _deliver()
    try:
        with mock.patch("plane.team.delivery.timezone.now", return_value=frozen):
            deliver_pending()
            deliver_pending()
    finally:
        _stop(patches)
    alert.refresh_from_db()
    assert alert.email_status == "sent"
    assert mail_cls.return_value.send.call_count == 1
    body = mail_cls.call_args.kwargs["body"]
    assert SECRET_TEXT not in body
    assert "You were mentioned" in body


@pytest.mark.django_db
@override_settings(WEB_URL=WEB_URL)
def test_individual_email_includes_html_with_workspace_and_no_secrets(team_env):
    alert = _notify(team_env, kind="question", key="question:html")
    patches, _, _, _, mail_cls = _deliver(redis_client=_redis(online=True))
    try:
        Alert.objects.filter(pk=alert.id).update(created_at=timezone.now() - timedelta(minutes=11), due=timezone.now())
        deliver_pending()
    finally:
        _stop(patches)
    alert.refresh_from_db()
    assert alert.email_status == "sent"
    mail = mail_cls.return_value
    mail.attach_alternative.assert_called_once()
    html = mail.attach_alternative.call_args[0][0]
    assert team_env["workspace"].name in html
    assert "View question" in html
    assert SECRET_TEXT not in html
    assert SECRET_TEXT not in mail_cls.call_args.kwargs["body"]
    assert mail_cls.call_args.kwargs["subject"] == "Question waiting"


@pytest.mark.django_db
@override_settings(WEB_URL=WEB_URL)
def test_email_send_zero_stays_retryable(team_env):
    alert = _notify(team_env, kind="question", key="question:retry")
    patches, _, _, _, mail_cls = _deliver(redis_client=_redis(online=True))
    mail_cls.return_value.send.return_value = 0
    try:
        Alert.objects.filter(pk=alert.id).update(created_at=timezone.now() - timedelta(minutes=11), due=timezone.now())
        deliver_pending()
    finally:
        _stop(patches)
    alert.refresh_from_db()
    assert alert.email_status == "queued"
    assert alert.attempts >= 1


@pytest.mark.django_db
@override_settings(WEB_URL=WEB_URL)
def test_bot_recipient_keeps_alert_skips_email_and_push(team_env):
    bot = _user("bot-agent@plane.so")
    bot.is_bot = True
    bot.save(update_fields=["is_bot"])
    WorkspaceMember.objects.create(workspace=team_env["workspace"], member=bot, role=15)
    ProjectMember.objects.create(
        project=team_env["project"],
        member=bot,
        workspace=team_env["workspace"],
        role=15,
    )
    alert = Alert.objects.create(
        workspace=team_env["workspace"],
        recipient=bot,
        project=team_env["project"],
        issue=team_env["issue"],
        kind="assignment",
        text="",
        key="assignment:bot:1",
        due=timezone.now(),
    )
    patches, _, _, expo, mail_cls = _deliver()
    try:
        deliver_pending()
    finally:
        _stop(patches)
    alert.refresh_from_db()
    assert alert.push_status == "skipped"
    assert alert.email_status == "skipped"
    assert (alert.receipt or {}).get("skipped") == "bot"
    expo.assert_not_called()
    mail_cls.return_value.send.assert_not_called()


@pytest.mark.django_db
@override_settings(WEB_URL=WEB_URL)
def test_daily_digest_attaches_html_with_workspace(team_env):
    team_env["profile"].preferences = {"email": True, "push": False, "digest": True}
    team_env["profile"].save(update_fields=["preferences"])
    alert = _notify(team_env)
    frozen = timezone.now()
    if frozen.hour < 8:
        frozen = frozen.replace(hour=9, minute=0, second=0, microsecond=0)
    Alert.objects.filter(pk=alert.id).update(
        created_at=frozen - timedelta(minutes=16),
        due=frozen,
        push_status="skipped",
    )
    patches, _, _, _, mail_cls = _deliver()
    try:
        with mock.patch("plane.team.delivery.timezone.now", return_value=frozen):
            deliver_pending()
    finally:
        _stop(patches)
    mail = mail_cls.return_value
    mail.attach_alternative.assert_called_once()
    html = mail.attach_alternative.call_args[0][0]
    assert team_env["workspace"].name in html
    assert "Plane daily digest" in html
    assert SECRET_TEXT not in html
    assert mail_cls.call_args.kwargs["subject"] == "Plane daily digest"


@pytest.mark.django_db
def test_digest_retries_only_when_due_and_counts_one_message(team_env):
    team_env["profile"].preferences = {"email": True, "push": False, "digest": True}
    team_env["profile"].save(update_fields=["preferences"])
    frozen = timezone.now().replace(hour=12, minute=0, second=0)
    alert = _notify(team_env)
    Alert.objects.filter(pk=alert.id).update(created_at=frozen - timedelta(hours=1), due=frozen, push_status="skipped")
    patches, _, _, _, mail_cls = _deliver(mail_send=mock.Mock(side_effect=[0, 1]))
    try:
        with mock.patch("plane.team.delivery.timezone.now", return_value=frozen):
            assert _deliver_digests() == 0
            assert _deliver_digests() == 0
            alert.refresh_from_db()
            assert alert.email_status == "queued" and alert.attempts == 1
        with mock.patch("plane.team.delivery.timezone.now", return_value=alert.due):
            assert _deliver_digests() == 1
            assert _deliver_digests() == 0
    finally:
        _stop(patches)
    assert mail_cls.return_value.send.call_count == 2


def _checklist_url(env, origin=WEB_URL):
    env["issue"].refresh_from_db()
    ident = f"{env['project'].identifier}-{env['issue'].sequence_id}"
    return f"{origin}/{env['workspace'].slug}/browse/{ident}/#qa"


def _qa_alert(env, key="qa-open"):
    return _notify(
        env,
        project_id=env["project"].id,
        issue_id=env["issue"].id,
        kind="qa",
        key=key,
        message=None,
    )


@pytest.mark.django_db
@override_settings(WEB_URL=WEB_URL)
def test_qa_email_and_push_open_checklist(team_env):
    alert = _qa_alert(team_env)
    patches, _, _, expo, mail_cls = _deliver()
    try:
        Alert.objects.filter(pk=alert.id).update(created_at=timezone.now() - timedelta(minutes=16), due=timezone.now())
        deliver_pending()
    finally:
        _stop(patches)
    checklist = _checklist_url(team_env)
    data = expo.call_args.kwargs["json"][0]["data"]
    assert data["kind"] == "qa"
    assert data["project_id"] == str(team_env["project"].id)
    assert data["issue_id"] == str(team_env["issue"].id)
    body = mail_cls.call_args.kwargs["body"]
    html = mail_cls.return_value.attach_alternative.call_args[0][0]
    assert checklist in body
    assert checklist in html
    assert "Open checklist" in html
    assert f"/projects/{team_env['project'].id}/issues/{team_env['issue'].id}/" not in body
    alert.refresh_from_db()
    assert alert.push_status == "sent"
    assert alert.email_status == "sent"


@pytest.mark.django_db
@override_settings(WEB_URL=WEB_URL, SINGLE_WORKSPACE_SLUG="test-workspace")
def test_qa_email_uses_single_workspace_checklist_path(team_env):
    alert = _qa_alert(team_env, key="qa-single")
    patches, _, _, _, mail_cls = _deliver(redis_client=_redis(online=True))
    try:
        Alert.objects.filter(pk=alert.id).update(created_at=timezone.now() - timedelta(minutes=16), due=timezone.now())
        deliver_pending()
    finally:
        _stop(patches)
    team_env["issue"].refresh_from_db()
    ident = f"{team_env['project'].identifier}-{team_env['issue'].sequence_id}"
    short = f"{WEB_URL}/browse/{ident}/#qa"
    body = mail_cls.call_args.kwargs["body"]
    assert short in body
    assert f"/{team_env['workspace'].slug}/browse/" not in body


@pytest.mark.django_db
@override_settings(WEB_URL=WEB_URL)
def test_qa_digest_opens_checklist(team_env):
    team_env["profile"].preferences = {"email": True, "push": False, "digest": True}
    team_env["profile"].save(update_fields=["preferences"])
    alert = _qa_alert(team_env, key="qa-digest")
    frozen = timezone.now()
    if frozen.hour < 8:
        frozen = frozen.replace(hour=9, minute=0, second=0, microsecond=0)
    Alert.objects.filter(pk=alert.id).update(
        created_at=frozen - timedelta(minutes=16),
        due=frozen,
        push_status="skipped",
    )
    patches, _, _, _, mail_cls = _deliver()
    try:
        with mock.patch("plane.team.delivery.timezone.now", return_value=frozen):
            deliver_pending()
    finally:
        _stop(patches)
    checklist = _checklist_url(team_env)
    body = mail_cls.call_args.kwargs["body"]
    html = mail_cls.return_value.attach_alternative.call_args[0][0]
    assert checklist in body
    assert checklist in html
    assert "Open checklist" in html
    alert.refresh_from_db()
    assert alert.email_status == "sent"


@pytest.mark.django_db
@override_settings(WEB_URL=WEB_URL)
def test_non_qa_assignment_keeps_issue_deep_link(team_env):
    alert = _notify(
        team_env,
        project_id=team_env["project"].id,
        issue_id=team_env["issue"].id,
        kind="assignment",
        key="assignment:url",
        message=None,
    )
    patches, _, _, expo, mail_cls = _deliver()
    try:
        Alert.objects.filter(pk=alert.id).update(created_at=timezone.now() - timedelta(minutes=16), due=timezone.now())
        deliver_pending()
    finally:
        _stop(patches)
    issue_link = f"/{team_env['workspace'].slug}/projects/{team_env['project'].id}/issues/{team_env['issue'].id}/"
    data = expo.call_args.kwargs["json"][0]["data"]
    assert "kind" not in data
    assert data["project_id"] == str(team_env["project"].id)
    assert data["issue_id"] == str(team_env["issue"].id)
    body = mail_cls.call_args.kwargs["body"]
    html = mail_cls.return_value.attach_alternative.call_args[0][0]
    assert issue_link in body
    assert "#qa" not in body
    assert "Open work item" in html
    assert "Open checklist" not in html


@pytest.mark.django_db
@override_settings(WEB_URL=WEB_URL)
def test_qa_missing_issue_does_not_invent_checklist(team_env):
    alert = Alert.objects.create(
        workspace=team_env["workspace"],
        recipient=team_env["recipient"],
        project=team_env["project"],
        issue=None,
        kind="qa",
        text="",
        key="qa-missing",
        due=timezone.now(),
        created_at=timezone.now() - timedelta(minutes=16),
    )
    patches, _, _, expo, mail_cls = _deliver()
    try:
        deliver_pending()
    finally:
        _stop(patches)
    data = expo.call_args.kwargs["json"][0]["data"]
    assert data.get("kind") == "qa"
    assert "issue_id" not in data
    body = mail_cls.call_args.kwargs["body"]
    assert "#qa" not in body
    assert "/browse/" not in body
    alert.refresh_from_db()
    assert alert.push_status == "sent"


@pytest.mark.django_db
@override_settings(WEB_URL=WEB_URL)
def test_stale_qa_alert_is_not_delivered(team_env):
    alert = Alert.objects.create(
        workspace=team_env["workspace"],
        recipient=team_env["recipient"],
        project=team_env["project"],
        issue=team_env["issue"],
        kind="qa",
        text="",
        key=f"qa:{team_env['issue'].id}:initial:{team_env['recipient'].id}",
        due=timezone.now(),
        created_at=timezone.now() - timedelta(minutes=16),
    )
    patches, _, _, expo, mail_cls = _deliver()
    try:
        with mock.patch("plane.teamqa.notices.still_needed", return_value=False):
            deliver_pending()
    finally:
        _stop(patches)
    alert.refresh_from_db()
    assert alert.push_status == "skipped"
    assert alert.email_status == "skipped"
    assert (alert.receipt or {}).get("skipped") == "qa_closed"
    expo.assert_not_called()
    mail_cls.return_value.send.assert_not_called()


@pytest.mark.django_db
def test_private_push_preview_names_sender_and_preserves_thread_without_raw_text(team_env):
    actor = team_env["actor"]
    actor.display_name = "Nora"
    actor.save(update_fields=["display_name"])
    _notify(team_env, kind="direct", key="incoming")
    patches, _, _, expo, _ = _deliver()
    try:
        deliver_pending()
    finally:
        _stop(patches)
    payload = expo.call_args.kwargs["json"][0]
    assert payload["title"] == "Message from Nora"
    assert payload["threadId"] and "collapseId" not in payload
    assert SECRET_TEXT not in str(payload)
    assert payload["data"]["message_id"] == team_env["message"].pk


@pytest.mark.django_db
def test_qa_retest_push_groups_only_repeated_reminders(team_env):
    from plane.team.delivery import _phone
    from plane.teamqa.models import Build, Check, Notice, Review

    issue = team_env["issue"]
    issue.refresh_from_db()
    review = Review.objects.create(issue=issue, workspace=team_env["workspace"], project=team_env["project"])
    build = Build.objects.create(review=review, fingerprint="a" * 64, evidence={})
    uid = team_env["recipient"].id
    check = Check.objects.create(
        build=build, signature="b" * 64, spec={"platform": "Xbox", "action": SECRET_TEXT},
        requested_tester_id=uid, status="retest",
    )
    key = f"qa:{build.id}:retest:{uid}"
    Notice.objects.create(build=build, key=key)
    alert = _qa_alert(team_env, key=key)
    first = _phone(alert, {})
    assert first["title"] == f"TEAM-{issue.sequence_id} · Retest ready"
    assert "1 check again on Xbox" in first["body"]
    assert first["collapseId"] == first["tag"] and len(first["collapseId"]) <= 64
    assert SECRET_TEXT not in str(first)
    check.requested_tester = None
    check.save(update_fields=["requested_tester"])
    assert "Xbox" not in _phone(alert, {})["body"]
    alert.key = f"qa:{build.id}:questions:{uid}"
    Notice.objects.create(build=build, key=alert.key)
    decision = _phone(alert, {})
    assert decision["threadId"] == first["threadId"]
    assert "collapseId" not in decision and "Answer" in decision["body"]


@pytest.mark.django_db
def test_question_reminder_opens_request_only_for_recipient(team_env):
    from plane.team.delivery import _phone
    from plane.team.models import Request

    room = team_env["room"]
    room.project = team_env["project"]
    room.purpose = "work"
    room.save(update_fields=["project", "purpose"])
    request = Request.objects.create(
        message=team_env["message"], recipient=team_env["recipient"], issue=team_env["issue"], kind="question"
    )
    alert = _notify(
        team_env, project_id=room.project_id, issue_id=request.issue_id,
        kind="question", key=f"coord:request:{request.id}:first", message=None,
    )
    data = {}
    preview = _phone(alert, data)
    assert data == {"room_id": str(room.pk), "message_id": request.message_id}
    assert "TEAM-" in preview["title"] and SECRET_TEXT not in str(preview)
    alert.key = f"coord:request:{request.id}:day2"
    lead_data = {}
    assert "Follow-up" in _phone(alert, lead_data)["title"]
    assert not lead_data
