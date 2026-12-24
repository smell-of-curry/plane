# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

import json
from collections import Counter
from contextlib import contextmanager
from copy import deepcopy
from types import SimpleNamespace
from unittest.mock import patch

import pytest
from rest_framework.test import APIClient

from plane.db.models import ProjectMember, User, WorkspaceMember
from plane.team.models import Participant, Profile, Room, Update
from plane.teamqa.models import Check, Notice
from plane.teamqa.notices import coordinate
from plane.teamqa.service import refresh
from plane.tests.contract.app.test_teamqa import CANDIDATE, DETAILS, SPEC, add_check, post, qa  # noqa: F401

pytestmark = [pytest.mark.contract, pytest.mark.django_db]


def _enable(qa, monkeypatch):
    config = {
        "owner": "team",
        "repositories": {"beh": "engine", "res": "assets"},
        "notifications": True,
        "reminder_minutes": 0,
    }
    monkeypatch.setenv("TEAM_QA_PROJECTS", json.dumps({str(qa.project.pk): config}))


def _tester(qa, room, name, devices, availability=""):
    user = User.objects.create(username=name, email=f"{name}@example.invalid")
    WorkspaceMember.objects.create(workspace=qa.workspace, member=user, role=15)
    ProjectMember.objects.create(project=qa.project, member=user, role=15)
    Participant.objects.create(room=room, user=user)
    Profile.objects.create(workspace=qa.workspace, user=user, devices=devices, availability=availability)
    client = APIClient()
    client.force_authenticate(user=user)
    return SimpleNamespace(pk=user.pk, client=client)


@contextmanager
def _sends(qa):
    with (
        patch("plane.team.agents.agent_for", return_value=qa.actor),
        patch("plane.team.agents.post_group", return_value=True) as group,
        patch("plane.team.delivery.notify", return_value=True) as notify,
    ):
        yield group, notify


def _new_head(qa, head):
    candidate = deepcopy(CANDIDATE)
    candidate["prs"][0]["head"] = candidate["beh"] = head * 40
    qa.probe.side_effect = lambda *args: (deepcopy(candidate), "")
    return refresh(qa.issue.pk)


def test_balanced_requests_are_not_claims_and_the_update_is_deduped(qa, monkeypatch):
    fields = add_check(qa)
    for number in range(3):
        post(qa, "add", {"build_id": fields["build_id"], "spec": {**SPEC, "action": f"Route {number}."}})
    post(qa, "add", {"build_id": fields["build_id"], "spec": {**SPEC, "platform": "Xbox"}})
    room = Room.objects.create(workspace=qa.workspace, project=qa.project, purpose="qa", kind="group")
    one = _tester(qa, room, "one", ["PC"])
    two = _tester(qa, room, "two", ["PC"])
    _tester(qa, room, "away", ["PC", "Xbox"], "vacation")
    _enable(qa, monkeypatch)
    rows = Check.objects.filter(build_id=fields["build_id"], revised_at=None)
    pc = rows.filter(spec__platform="PC")
    with _sends(qa) as (group, notify):
        coordinate(fields["build_id"])
        coordinate(fields["build_id"])
        assert Counter(pc.values_list("requested_tester_id", flat=True)) == {one.pk: 2, two.pk: 2}
        assert rows.get(spec__platform="Xbox").requested_tester_id is None
        assert not rows.exclude(status=Check.Status.UNTESTED).exists()
        assert not rows.filter(tester__isnull=False).exists()
        assert group.call_count == 1
        assert sorted(call.args[2] for call in notify.call_args_list) == sorted([str(one.pk), str(two.pk)])
        update = Update.objects.get(kind="qa")
        assert update.author_id == qa.actor.pk and update.item_id == qa.issue.pk
        assert "0/5 passed" in update.text and "PC ×4" in update.text
        assert "No available tester: Xbox ×1" in update.text
        assert CANDIDATE["join"] not in update.text

        check = pc.filter(requested_tester_id=one.pk).first()
        claim = {**fields, "check_id": str(check.pk)}
        post(qa, "claim", claim, client=one.client)
        post(qa, "release", claim, client=one.client)
        check.refresh_from_db()
        assert check.status == Check.Status.UNTESTED and check.requested_tester_id is None
        coordinate(fields["build_id"])
        check.refresh_from_db()
        assert check.status == Check.Status.UNTESTED and check.requested_tester_id == two.pk
        assert notify.call_count == 2 and Update.objects.filter(kind="qa").count() == 1

        post(qa, "claim", claim, client=two.client)
        post(qa, "failed", {**claim, **DETAILS, "actual": "Empty."}, client=two.client)
        coordinate(fields["build_id"])
        coordinate(fields["build_id"])
        assert Update.objects.filter(kind="qa").count() == 2
        assert "1 failed" in Update.objects.filter(kind="qa").order_by("-created_at").first().text


def test_claimed_initial_request_is_not_a_retest_but_a_failure_is(qa, monkeypatch):
    fields = add_check(qa)
    post(qa, "add", {"build_id": fields["build_id"], "spec": {**SPEC, "action": "Second route."}})
    room = Room.objects.create(workspace=qa.workspace, project=qa.project, purpose="qa", kind="group")
    tester = _tester(qa, room, "one", ["PC"])
    _enable(qa, monkeypatch)
    with _sends(qa):
        coordinate(fields["build_id"])
    first, second = Check.objects.filter(build_id=fields["build_id"]).order_by("created_at", "id")
    assert first.requested_tester_id == second.requested_tester_id == tester.pk
    post(qa, "claim", {**fields, "check_id": str(first.pk)}, client=tester.client)
    failing = {**fields, "check_id": str(second.pk)}
    post(qa, "claim", failing, client=tester.client)
    post(qa, "failed", {**failing, **DETAILS, "actual": "Empty."}, client=tester.client)

    build = _new_head(qa, "e")
    assert build.checks.get(signature=first.signature).status == Check.Status.UNTESTED
    retest = build.checks.get(signature=second.signature)
    assert retest.status == Check.Status.RETEST and retest.requested_tester_id == tester.pk
    current = {"build_id": str(build.pk), "check_id": str(retest.pk)}
    post(qa, "claim", current, client=tester.client)
    post(qa, "release", current, client=tester.client)
    retest.refresh_from_db()
    assert retest.status == Check.Status.RETEST and retest.requested_tester_id == tester.pk


def test_build_nobody_was_told_about_does_not_hide_new_scope(qa, monkeypatch):
    add_check(qa)
    room = Room.objects.create(workspace=qa.workspace, project=qa.project, purpose="qa", kind="group")
    tester = _tester(qa, room, "one", ["PC"])
    build = _new_head(qa, "e")
    assert not Notice.objects.exists()
    _enable(qa, monkeypatch)
    with _sends(qa) as (group, notify):
        coordinate(build.pk)
    assert group.call_count == 1
    notify.assert_called_once()
    assert notify.call_args.args[2] == str(tester.pk)
    assert "requested from you" in notify.call_args.args[4]



def test_next_follow_up_requires_a_full_working_shift(qa):
    from datetime import datetime, timedelta, timezone
    from plane.teamqa.models import Build
    from plane.teamqa.notices import _follow_up

    fields = add_check(qa)
    build = Build.objects.get(pk=fields["build_id"])
    uid = qa.actor.pk
    friday = datetime(2026, 12, 18, 15, tzinfo=timezone.utc)
    monday = friday + timedelta(days=3)
    Notice.objects.create(key=f"qa:{build.pk}:unclaimed:{uid}", build=build)
    Notice.objects.filter(build=build).update(created_at=friday)
    with _sends(qa) as (_, notify):
        _follow_up(build, "unclaimed", uid, "Pending", monday - timedelta(minutes=1))
        assert not notify.called
        _follow_up(build, "unclaimed", uid, "Pending", monday)
        _follow_up(build, "unclaimed", uid, "Pending", monday)
        notify.assert_called_once()


def test_retest_routes_to_the_required_device_after_a_cross_platform_failure(qa, monkeypatch):
    fields = add_check(qa)
    room = Room.objects.create(workspace=qa.workspace, project=qa.project, purpose="qa", kind="group")
    xbox = _tester(qa, room, "console", ["Xbox"])
    pc = _tester(qa, room, "desktop", ["PC"])
    _enable(qa, monkeypatch)
    with _sends(qa) as (group, notify):
        coordinate(fields["build_id"])
        text = group.call_args.args[3]
        assert "1 open · PC" in text and SPEC["expected"] not in text
        post(qa, "claim", fields, client=xbox.client)
        post(qa, "failed", {**fields, **DETAILS, "device": "Xbox", "actual": "Stuck."}, client=xbox.client)
        notify.reset_mock()
        build = _new_head(qa, "e")
        coordinate(build.pk)
        row = build.checks.get()
        assert row.status == Check.Status.RETEST and row.requested_tester_id == pc.pk
        assert row.tester_id is None and row.bug_id
        assert notify.call_count == 1 and notify.call_args.args[2] == str(pc.pk)
