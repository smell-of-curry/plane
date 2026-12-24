# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Lock-screen QA copy stays purpose-specific and drops unsafe metadata."""

import pytest

from plane.team.push_copy import qa_copy

pytestmark = pytest.mark.unit

PURPOSES = ("initial", "retest", "due", "coverage", "unclaimed", "failure", "questions")
LEAKS = (
    "QA needs your attention",
    "Join from the hub.",
    "Where should testers spawn?",
    "https://evil.example/secret",
    "/browse/PB-12/#qa",
    "Inventory",
    "Hub → PR-87",
    "a" * 40,
)


def _text(pair):
    title, body = pair
    return f"{title} {body}"


def test_known_purposes_are_distinct_and_actionable():
    copies = {purpose: qa_copy(purpose, "PB-12", ("PC",), 2) for purpose in PURPOSES}
    titles = [title for title, _ in copies.values()]
    bodies = [body for _, body in copies.values()]
    assert len(set(titles)) == len(PURPOSES)
    assert len(set(bodies)) == len(PURPOSES)
    assert copies["initial"] == ("PB-12 · Ready to test", "2 checks ready on PC. Claim one to start.")
    assert copies["retest"] == ("PB-12 · Retest ready", "Run 2 checks again on PC and record the result.")
    assert "Record or release" in copies["due"][1]
    assert "Review coverage" in copies["coverage"][1]
    assert "still open" in copies["unclaimed"][1]
    assert "failed check on PC" in copies["failure"][1]
    assert "Answer" in copies["questions"][1]
    for title, body in copies.values():
        assert "PB-12" in title
        assert all(leak not in title + body for leak in LEAKS)


def test_notice_key_variants_normalize():
    assert qa_copy("failure-3f2a", "PB-12", ("Xbox",)) == qa_copy("failure", "PB-12", ("Xbox",))
    assert qa_copy("unclaimed-2026-12-24", "PB-12", ("PC",), 1) == qa_copy("unclaimed", "PB-12", ("PC",), 1)
    assert "3f2a" not in _text(qa_copy("failure-3f2a", "PB-12"))
    assert "2026-12-24" not in _text(qa_copy("unclaimed-2026-12-24", "PB-12"))


def test_only_structured_metadata_reaches_lock_screen():
    assert qa_copy("unknown", "PB-12") == qa_copy(None, "PB-12")
    for bad in LEAKS:
        assert bad not in _text(qa_copy(bad, bad, (bad,), bad))
    title, body = qa_copy("retest", " pb-12 ", ("pc", "Nintendo Switch", "Steam Deck", "PC"), 3)
    assert title == "PB-12 · Retest ready"
    assert body == "Run 3 checks again on PC or Nintendo Switch and record the result."
    for bad in (0, 101, True, "8", None):
        assert qa_copy("initial", None, (), bad)[1] == "Checks ready. Claim one to start."
    assert "1 check still open" in qa_copy("unclaimed", "PB-12", ["Any"], 1)[1]
    assert qa_copy("blocked", "PB-12")[0] != qa_copy("failure", "PB-12")[0]
