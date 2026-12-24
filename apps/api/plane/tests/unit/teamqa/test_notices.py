# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

from collections import Counter
from types import SimpleNamespace

import pytest

from plane.teamqa.coverage import coverage_digest
from plane.teamqa.lead_request import lead_copy
from plane.teamqa.notices import (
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
