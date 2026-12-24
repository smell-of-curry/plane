# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

from collections import Counter
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import Mock, patch

import pytest

from plane.teamqa.coverage import coverage_digest
from plane.teamqa.lead_request import lead_copy
from plane.teamqa.notices import (
    _invite,
    _remind,
    _reminder_rows,
    coverage_copy,
    due_copy,
    failure_copy,
    questions_copy,
    request_copy,
    retest_copy,
    staff_copy,
    unclaimed_copy,
)
from plane.teamqa.release import staff_digest

pytestmark = pytest.mark.unit

ACTION = "Join from the hub."
EXPECTED = "Start with the correct inventory."
JOIN = "Hub → PR-87"


def _review():
    return SimpleNamespace(
        project=SimpleNamespace(identifier="PB"),
        issue=SimpleNamespace(sequence_id=12, name="Review"),
        workspace=SimpleNamespace(slug="pokebedrock"),
    )


def _build(**evidence):
    data = {"join": JOIN, "server": "PR-87", "beh": "a" * 40, "res": "b" * 40}
    data.update(evidence)
    return SimpleNamespace(evidence=data, questions="Where should testers spawn?", review=_review())


def _row(action=ACTION, platform="PC", expected=EXPECTED, status="untested"):
    return SimpleNamespace(
        spec={"action": action, "platform": platform, "expected": expected, "setup": "Use two disposable accounts."},
        status=status,
        test_case=SimpleNamespace(spec={"action": action, "platform": platform}),
        action="failed",
    )


def _assert_plain(text):
    assert text == text.strip()
    assert "\n\n" not in text
    assert "  " not in text
    assert "\t" not in text
    assert not any(line != line.strip() for line in text.splitlines())


def test_staff_copy_keeps_action_device_join_and_next_step():
    text = staff_copy(_review(), _build(), [_row()])
    _assert_plain(text)
    assert ACTION in text
    assert "1 open · PC" in text
    assert f"Join: {JOIN}" in text
    assert "Claim a check for your device in QA" in text
    assert "/browse/PB-12/#qa" in text
    assert EXPECTED not in text
    assert "PB-12 ·" not in text
    assert "Review" not in text
    assert "a" * 10 not in text
    assert "Hide account details" not in text


def test_request_and_retest_copy_stay_specific():
    review, build, row = _review(), _build(), _row()
    invited = request_copy(review, build, [row])
    _assert_plain(invited)
    assert "requested from you" in invited
    assert ACTION in invited and "PC" in invited and JOIN in invited
    assert "/browse/PB-12/#qa" in invited
    retest = retest_copy(review, build, {"PC"}, [row])
    _assert_plain(retest)
    assert "retest" in retest
    assert "requested from you: 1" in retest
    assert ACTION in retest and JOIN in retest


def test_reminders_failures_and_questions_keep_the_next_step():
    review, build, row = _review(), _build(), _row()
    unclaimed = unclaimed_copy(review, build, [row], 1)
    open_need = unclaimed_copy(review, build, [row], 0)
    due = due_copy(review, build, "2026-12-24", [row])
    coverage = coverage_copy(review, build, 2, "2026-12-24")
    failed = failure_copy(review, build, row)
    question = questions_copy(review, build)
    for text in (unclaimed, open_need, due, coverage, failed, question):
        _assert_plain(text)
        assert "PB-12" in text
        assert "/browse/PB-12/#qa" in text
    assert "requested from you still unclaimed" in unclaimed and ACTION in unclaimed
    assert "Still needs a tester on PC" in open_need
    assert "due 2026-12-24" in due and "PC" in due
    assert "2 checks still open" in coverage
    assert f"Check failed on PC.\n{ACTION}" in failed
    assert "decision before testing" in question


def test_copy_strips_raw_urls_and_falls_back_when_join_is_missing():
    dirty = staff_copy(
        _review(),
        _build(join=""),
        [_row(action="Open https://evil.example/secret and join.")],
    )
    _assert_plain(dirty)
    assert "https://evil.example" not in dirty
    assert "[link omitted]" in dirty
    assert "Server: PR-87" in dirty


def test_generated_digests_drop_repeated_titles_and_hashes():
    digest = coverage_digest("PR-87", 5, 0, 0, 0, 0, 0, Counter({"PC": 4}), Counter({"Xbox": 1}))
    _assert_plain(digest)
    assert "0/5 passed" in digest and "PC ×4" in digest
    assert "No available tester: Xbox ×1" in digest
    assert JOIN not in digest
    assert "PB-12" not in digest
    staff = "\n".join(staff_digest(_build(), [_row(status="passed")], "Inventory"))
    _assert_plain(staff)
    assert "PB-12 · Inventory" in staff
    assert f"Join: {JOIN}" in staff
    assert f"[passed] PC · {ACTION} → {EXPECTED}" in staff
    assert "BEH" not in staff and "RES" not in staff
    assert "2P" not in staff
    lead = lead_copy(_review(), _build())
    _assert_plain(lead)
    assert "Need a decision before testing PB-12." in lead
    assert "Where should testers spawn?" in lead
    assert "/browse/PB-12/#qa" in lead
    assert "Inventory" not in lead


def _beta_row(signature, tester, action, platform="Any", status="retest"):
    row = _row(action, platform, status=status)
    row.previous_id = None
    row.signature = signature
    row.pk = f"check-{signature}"
    row.requested_tester_id = tester
    return row


def test_beta_retest_invites_only_affected_tester_once_across_refreshes():
    build = _build(server="BETA", join="Hub → BETA", beta_impact={"retests": ["movement", "creative"]})
    build.id = "build"
    review = build.review
    review.workspace_id, review.project_id, review.issue_id = "workspace", "project", "issue"
    rows = [
        _beta_row("unrelated", "alice", "Open the shop.", "Xbox"),
        _beta_row("pending", "bob", "Repeat the race."),
        _beta_row("open", "alice", "Collect an egg.", status="untested"),
        _beta_row("movement", "alice", "Move once after joining.", "PC"),
        _beta_row("creative", "alice", "Enter Creative.", "PlayStation"),
    ]
    testers = {"alice": _tester(), "bob": _tester()}
    with (
        patch("plane.teamqa.notices.Notice.objects.get_or_create", side_effect=[(None, True), (None, False)]) as once,
        patch("plane.team.delivery.notify", return_value=True) as notify,
        patch("plane.team.agents.post_group") as group,
    ):
        for _ in range(2):
            assert _invite(review, build, rows, testers, {"qa"}, {}) == {"alice"}
        group.assert_not_called()
        notify.assert_called_once()
        assert [c.kwargs["key"] for c in once.call_args_list] == ["qa:build:retest:alice"] * 2
        assert notify.call_args.args[2] == "alice"
        text = notify.call_args.args[4]
        assert "Move once after joining." in text and "PC, PlayStation" in text and "Hub → BETA" in text
        assert "Xbox" not in text and "shop" not in text and "egg" not in text


def _tester():
    return SimpleNamespace(user_timezone="UTC", display_name="Tester")


def test_beta_restart_does_not_invite_or_remind_for_a_pending_retest():
    build = _build(server="BETA", beta_impact={"retests": []})
    build.records = Mock()
    build.records.filter.return_value.values_list.return_value = []
    review = build.review
    review.issue.target_date = None
    testers = {"alice": _tester(), "bob": _tester()}
    rows = [_beta_row("pending", "alice", "Repeat the race."), _beta_row("fallback", None, "Open the shop.")]
    now = datetime(2026, 12, 21, 15, tzinfo=timezone.utc)
    starts = {uid: now - timedelta(hours=4) for uid in testers}
    with (
        patch("plane.teamqa.notices.timezone.now", return_value=now),
        patch("plane.teamqa.notices._once") as invite,
        patch("plane.teamqa.notices._follow_up") as follow_up,
    ):
        assert _invite(review, build, rows, testers, {"qa"}, {}) == set()
        _remind(review, build, rows, testers, testers, {}, 120, starts)
        invite.assert_not_called()
        follow_up.assert_not_called()
        carried = _beta_row("open", "bob", "Repeated task.", status="untested")
        carried.previous_id = "previous"
        rows.append(carried)
        _remind(review, build, rows, testers, testers, {}, 120, starts)
        follow_up.assert_not_called()
        rows.append(_beta_row("new", "bob", "Collect an egg.", status="untested"))
        _remind(review, build, rows, testers, testers, {}, 120, starts)
        follow_up.assert_called_once()
        assert follow_up.call_args.args[2] == "bob"
        assert "Collect an egg." in follow_up.call_args.args[3]
        assert "shop" not in follow_up.call_args.args[3]


def test_beta_reminders_keep_affected_and_human_work_and_leave_other_candidates_unchanged():
    build = _build(server="BETA", beta_impact={"retests": ["movement"]})
    rows = [
        _beta_row("inherited", "alice", "Old retest."),
        _beta_row("movement", "alice", "Move after joining."),
        _beta_row("manual", "bob", "Follow a revised step."),
        _beta_row("untested", "bob", "Try a new step.", status="untested"),
    ]
    build.records = Mock()
    build.records.filter.return_value.values_list.return_value = [rows[2].pk]
    assert _reminder_rows(build, rows) == rows[1:]
    assert _reminder_rows(_build(), rows) == rows
    assert _reminder_rows(_build(server="BETA"), rows) == rows
