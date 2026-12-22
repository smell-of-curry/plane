# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import patch

import httpx
import pytest

from plane.teamqa.connectors import (
    Unavailable,
    _record_pr,
    _run_receipt,
    beta_matches,
    beta_review,
    clean,
    links_for,
    load_artifact,
    origin,
    project_settings,
)
from plane.teamqa.notices import _notifications_enabled, _remind, working_minutes
from plane.teamqa.preview import (
    _dependencies,
    _match_beta_server,
    _match_server,
    _resolve_resource,
    _validate_pins,
    identity,
    observe,
)


pytestmark = pytest.mark.unit

CONFIG = {"owner": "team", "repositories": {"beh": "behavior", "res": "resources"}}
BEH = {"number": 71, "state": "open", "preview": True, "head": "a" * 40, "branch": "feature"}
RES = {"number": 12, "state": "open", "head": "b" * 40, "branch": "feature"}
SERVER = {
    "type": "pr",
    "name": "PR-71",
    "prNumber": 71,
    "status": "running",
    "branch": "feature",
    "resBranch": "feature",
    "behRevision": "a" * 40,
    "resRevision": "b" * 7,
    "updatedAt": "2026-12-21T13:00:00Z",
}


def test_only_explicit_workspace_pull_links(monkeypatch):
    monkeypatch.setenv("TEAM_QA_FORGEJO_URL", "https://source.example")
    base = "https://source.example/team/behavior/pulls/71"
    assert links_for(
        CONFIG,
        [
            base,
            base + "/",
            base + "?t=ignored",
            base + "/../../other",
            base.replace("source.example", "source.example.other"),
            base.replace("team", "another-team"),
            base.replace("behavior", "other"),
        ],
    ) == [("beh", 71)]
    assert not links_for(CONFIG, [base + "?t=ignored", base.replace("source.example", "a@source.example")])
    monkeypatch.setenv("TEAM_QA_MANAGER_URL", "http://qa-manager:8001")
    with pytest.raises(Unavailable):
        origin("MANAGER")
    monkeypatch.setenv("TEAM_QA_INTERNAL_MANAGER_HOST", "qa-manager:8001")
    assert origin("MANAGER") == "http://qa-manager:8001"
    monkeypatch.setenv("TEAM_QA_MANAGER_URL", "http://qa-manager:8002")
    with pytest.raises(Unavailable):
        origin("MANAGER")


@pytest.mark.parametrize(
    "change",
    [
        {"type": "beta"},
        {"name": "PR-72"},
        {"prNumber": 70},
        {"behRevision": None},
        {"status": "starting"},
        {"branch": "different"},
        {"behRevision": "c" * 40},
    ],
)
def test_never_certify_the_wrong_server(change):
    with pytest.raises(Unavailable):
        _match_server([{**SERVER, **change}], {"beh": BEH, "res": RES}, CONFIG)


def test_fallback_is_evidence_for_behavior_only():
    fallback = {**SERVER, "resBranch": None, "resRevision": "2.3.1"}
    assert _resolve_resource(None, CONFIG, fallback, None) == "2.3.1"
    with pytest.raises(Unavailable, match="fell back"):
        _resolve_resource(None, CONFIG, fallback, RES)
    with pytest.raises(Unavailable):
        _match_server([SERVER], {"res": RES}, CONFIG)
    setup = {**CONFIG, "res_previews": {"12": {"server_number": 71, "beh": "a" * 40}}}
    assert _match_server([SERVER], {"res": RES}, setup) == SERVER


def test_short_res_identifier_requires_the_complete_revision():
    with patch("plane.teamqa.preview._json", return_value={"sha": "b" * 7 + "d" * 33}):
        with pytest.raises(Unavailable):
            _resolve_resource(None, CONFIG, SERVER, RES)
    with patch("plane.teamqa.preview._json", return_value={"sha": "b" * 40}):
        assert _resolve_resource(None, CONFIG, SERVER, RES) == RES["head"]
    with pytest.raises(Unavailable):
        _match_server([SERVER], {"beh": BEH, "res": {**RES, "branch": "other"}}, CONFIG)
    with pytest.raises(Unavailable):
        _validate_pins(CONFIG, {"data": RES}, {"data": "a" * 40})
    with pytest.raises(Unavailable):
        _validate_pins(CONFIG, {"showdown": RES}, {"showdown": "file:archive.tgz"})


def test_receipt_rejects_an_old_green_run_and_drops_sensitive_metadata():
    stamp = int(datetime.fromisoformat(SERVER["updatedAt"]).timestamp() * 1000)
    old = {
        "key": "pr-71",
        "runId": "run-pr-71-123456",
        "status": "passed",
        "startedAtMs": stamp - 1,
        "totals": {"passed": 102, "skipped": 0, "failed": 0},
    }
    current = {
        **old,
        "runId": "run-pr-71-123457",
        "status": "error",
        "startedAtMs": stamp + 500,
        "viewPath": "/private",
        "botLog": ["private"],
        "artifactDir": "/private",
        "artifacts": [{"kind": "screenshot", "path": "private", "bytes": 10}],
    }
    assert not _run_receipt([old], SERVER)
    assert not _run_receipt([{**current, "resRevision": "c" * 7}], SERVER)
    receipt = _run_receipt([old, current], SERVER)
    assert receipt["status"] == "error"
    assert receipt["coverage"] == "time only"
    assert receipt["artifacts"] == [{"kind": "screenshot", "index": 0}]
    assert "private" not in str(receipt)


def test_exactly_one_candidate_per_revision_deployment_and_plan():
    model = {
        "prs": [{"repo": "behavior", "number": 7, "head": BEH["head"]}],
        "deployed": SERVER["updatedAt"],
        "server": SERVER["name"],
        "beh": BEH["head"],
        "res": RES["head"],
        "plan": "approved",
    }
    assert identity(model) == identity({**model, "run": {"status": "passed"}})
    for key in ("deployed", "server", "beh", "res", "plan"):
        assert identity(model) != identity({**model, key: "replaced"})


def test_ci_cannot_certify_an_offline_preview():
    with (
        patch("plane.teamqa.preview._record_pr", return_value={**BEH, "role": "beh", "ci": "success"}),
        patch("plane.teamqa.preview._json", return_value={"servers": []}),
    ):
        evidence, reason = observe(CONFIG, [("beh", 71)], {})
    assert "offline" in reason
    assert evidence["prs"][0]["ci"] == "success"
    assert not evidence.get("join")


def test_two_working_hours_across_a_weekend():
    start = datetime(2026, 12, 18, 16, 0, tzinfo=timezone.utc)
    assert working_minutes(start, datetime(2026, 12, 21, 9, 59, tzinfo=timezone.utc)) == 119
    assert working_minutes(start, datetime(2026, 12, 21, 10, 0, tzinfo=timezone.utc)) == 120


def test_web_submission_rechecks_current_head_and_label_before_reusing_display_fields(monkeypatch):
    monkeypatch.setenv("TEAM_QA_FORGEJO_URL", "https://source.example")
    pull = {
        "number": 71,
        "state": "open",
        "labels": [],
        "user": {"login": "reviewer"},
        "head": {"repo_id": 42, "sha": BEH["head"], "ref": "feature"},
        "base": {"repo_id": 42},
    }
    previous = {"head": BEH["head"], "url": "https://source.example/team/behavior/pulls/71", "ci": "success"}
    with patch("plane.teamqa.connectors._json", return_value=pull) as request:
        loaded = _record_pr(None, CONFIG, "beh", 71, previous, True)
        assert request.call_count == 1
        assert loaded["ci"] == "success"
        assert loaded["preview"] is False
        pull["head"]["repo_id"] = 43
        with pytest.raises(Unavailable):
            _record_pr(None, CONFIG, "beh", 71, previous, True)


def test_non_pack_changes_need_deployment_specific_evidence(monkeypatch):
    monkeypatch.setenv("TEAM_QA_PROJECTS", '{"p":{"owner":"team","repositories":{"manager":"server"}}}')
    assert project_settings("p")["repositories"] == {"manager": "server"}
    prs = {"manager": {"head": "c" * 40}}
    report = {"server": "PR-71", "deployed": SERVER["updatedAt"], "beh": BEH["head"], "res": RES["head"]}
    with pytest.raises(Unavailable):
        _dependencies(CONFIG, prs, report)
    configuration = {"installed_dependencies": {"PR-71": {**report, "revisions": {"manager": "c" * 40}}}}
    _dependencies(configuration, prs, report)
    with pytest.raises(Unavailable):
        _dependencies(configuration, prs, {**report, "deployed": "different"})
    with pytest.raises(Unavailable):
        _validate_pins(CONFIG, {"sdk": BEH}, {"sdk": "b" * 40})


def test_untrusted_preview_text_filters_links_and_credentials():
    sample = "Use the preview https://example.invalid/item?token=hidden or Authorization: Bearer privateValue."
    output = clean(sample)
    assert "hidden" not in output
    assert "privateValue" not in output
    assert "https" not in output


def test_private_media_is_bounded_by_kind_size_and_exact_run(monkeypatch):
    monkeypatch.setenv("TEAM_QA_MANAGER_URL", "https://manager.example")
    monkeypatch.setenv("TEAM_QA_MANAGER_TOKEN", "disposable")
    image = b"\x89PNG\r\n\x1a\nexample"
    run_id = "run-pr-71-1234"
    with patch("plane.teamqa.connectors.httpx.stream") as fetch:
        fetch.return_value.__enter__.return_value = httpx.Response(200, content=image)
        body, mime = load_artifact(run_id, 0, "screenshot")
        with body:
            assert mime == "image/png"
            assert body.read() == image
        assert fetch.call_args.args == ("GET", f"https://manager.example/dev-servers/tests/{run_id}/artifacts/0")
        assert fetch.call_args.kwargs["follow_redirects"] is False
        fetch.reset_mock()
        with pytest.raises(Unavailable):
            load_artifact("../unverified", 0, "screenshot")
        fetch.assert_not_called()
        for reply in (
            httpx.Response(307, headers={"Location": "https://other.example"}),
            httpx.Response(200, content=b"<html>"),
            httpx.Response(200, content=image, headers={"Content-Length": "999999999"}),
            httpx.Response(200, content=image, headers={"Content-Length": str(len(image) + 1)}),
        ):
            fetch.return_value.__enter__.return_value = reply
            with pytest.raises(Unavailable):
                load_artifact(run_id, 0, "screenshot")


def test_due_claims_and_lead_escalation_respect_local_working_days():
    friday = datetime(2026, 12, 18, 14, tzinfo=timezone.utc)
    review = SimpleNamespace(issue=SimpleNamespace(target_date=friday.date()))
    build = SimpleNamespace(prepared_at=friday)
    row = SimpleNamespace(status="claimed", tester_id="tester", spec={"platform": "PC"})
    active = {role: SimpleNamespace(user_timezone="UTC") for role in ("tester", "lead", "manager")}
    testers = {"tester": active["tester"]}
    with (
        patch("plane.teamqa.notices.feature", return_value="Review"),
        patch("plane.teamqa.notices._once") as post,
        patch("plane.teamqa.notices._lead_ids", side_effect=lambda review, role, active: {role or "lead"}),
        patch("plane.teamqa.notices.timezone.now", return_value=friday) as clock,
    ):
        _remind(review, build, [row], active, testers, {}, 120, {})
        assert [(c.args[1], c.args[3]) for c in post.call_args_list] == [("due", "tester"), ("coverage", "manager")]
        post.reset_mock()
        clock.return_value = friday.replace(day=19)
        _remind(review, build, [row], active, testers, {}, 120, {})
        post.assert_not_called()
        clock.return_value = friday.replace(day=21)
        _remind(review, build, [row], active, testers, {}, 120, {})
        assert any(c.args[1] == "coverage" and c.args[3] == "lead" for c in post.call_args_list)


BETA = {"beh": "c" * 40, "res": "d" * 40}
BETA_PRS = {
    "beh": {**BEH, "state": "merged", "preview": False, "merge_sha": BETA["beh"], "number": 937, "role": "beh"},
    "res": {**RES, "state": "merged", "merge_sha": BETA["res"], "number": 98, "role": "res"},
}
BETA_SERVER = {
    "type": "beta",
    "name": "BETA",
    "status": "running",
    "branch": "main",
    "resBranch": "main",
    "behRevision": BETA["beh"],
    "resRevision": BETA["res"][:7],
    "updatedAt": SERVER["updatedAt"],
}


def test_beta_review_is_opt_in_per_issue_and_notifications_are_separate():
    config = {**CONFIG, "notifications": True, "beta_reviews": {"issue": BETA}}
    review = SimpleNamespace(issue_id="issue")
    build = SimpleNamespace(evidence={"server": "BETA", **BETA})
    assert beta_review(config, "other-issue") is None
    assert beta_review(config, "issue") == BETA
    assert beta_matches(config, "issue", build.evidence)
    assert not beta_matches(config, "other-issue", build.evidence)
    assert not beta_matches(config, "issue", {**build.evidence, "beh": BEH["head"]})
    assert not _notifications_enabled(review, build, config)
    config["beta_reviews"]["issue"] = {**BETA, "notifications": True}
    assert _notifications_enabled(review, build, config)
    assert not _notifications_enabled(review, build, {**config, "notifications": False})
    config["beta_reviews"]["issue"] = {**BETA, "res": "d" * 7}
    with pytest.raises(Unavailable):
        beta_review(config, "issue")


@pytest.mark.parametrize(
    "change",
    [
        {"type": "pr"},
        {"name": "PR-937"},
        {"status": "starting"},
        {"branch": "feature"},
        {"resBranch": None},
        {"resBranch": "feature"},
        {"behRevision": BEH["head"]},
        {"updatedAt": "2026-12-21T13:00:00"},
    ],
)
def test_beta_never_accepts_a_different_or_incomplete_deployment(change):
    with pytest.raises(Unavailable):
        _match_beta_server([{**BETA_SERVER, **change}], BETA_PRS, BETA)


def test_beta_requires_both_linked_merged_prs_at_the_approved_sha():
    assert _match_beta_server([SERVER, BETA_SERVER], BETA_PRS, BETA) == BETA_SERVER
    with pytest.raises(Unavailable):
        _match_beta_server([BETA_SERVER, BETA_SERVER], BETA_PRS, BETA)
    with pytest.raises(Unavailable):
        _match_beta_server([BETA_SERVER], {"beh": BETA_PRS["beh"]}, BETA)
    with pytest.raises(Unavailable):
        _match_beta_server([BETA_SERVER], {**BETA_PRS, "beh": BEH}, BETA)
    with pytest.raises(Unavailable):
        _match_beta_server([BETA_SERVER], {**BETA_PRS, "res": {**BETA_PRS["res"], "merge_sha": RES["head"]}}, BETA)
    with pytest.raises(Unavailable):
        _match_server([BETA_SERVER], BETA_PRS, CONFIG)


def test_beta_observation_rechecks_exact_packs_and_pins_and_receipts_without_artifacts():
    stamp = int(datetime.fromisoformat(BETA_SERVER["updatedAt"]).timestamp() * 1000)
    pins = {"data": "e" * 40, "showdown": "file:source.tgz", "sdk": "f" * 40, "archive_integrity": "sha512-1"}
    run = {
        "key": "beta",
        "runId": "run-beta-123457",
        "status": "passed",
        "startedAtMs": stamp + 500,
        "artifacts": [{"kind": "screenshot", "bytes": 10}],
        "totals": {"passed": 102},
    }
    refs = [("beh", 937), ("res", 98)]
    with (
        patch("plane.teamqa.preview._record_pr", side_effect=lambda client, config, role, *args: BETA_PRS[role]),
        patch("plane.teamqa.preview._pins", return_value=pins) as read_pins,
        patch(
            "plane.teamqa.preview._json",
            side_effect=[{"servers": [BETA_SERVER]}, {"sha": BETA["res"]}, {"runs": [run]}],
        ) as request,
    ):
        report, reason = observe(CONFIG, refs, {}, beta=BETA)
        assert not reason
        assert report["server"] == "BETA" and report["join"].endswith("BETA")
        assert report["beh"] == BETA["beh"] and report["res"] == BETA["res"]
        assert report["run"]["id"] == run["runId"]
        assert report["run"]["coverage"] == "time only"
        assert report["run"]["artifacts"] == []
        assert report["pins"] == pins
        read_pins.assert_called_once_with(request.call_args.args[0], CONFIG, BETA["beh"])
        assert request.call_args.args[1:] == ("MANAGER", "/dev-servers/beta/tests")
        request.side_effect = [
            {"servers": [BETA_SERVER]},
            {"sha": BETA["res"]},
            {"runs": [{**run, "startedAtMs": stamp - 1}]},
        ]
        refreshed, reason = observe(CONFIG, refs, report, quick=True, beta=BETA)
        assert not reason and refreshed["run"] == {}
        assert read_pins.call_count == 2
        request.side_effect = [{"servers": [BETA_SERVER]}, {"sha": BETA["res"][:7] + "e" * 33}]
        _, reason = observe(CONFIG, refs, report, quick=True, beta=BETA)
        assert reason
        request.side_effect = [{"servers": [BETA_SERVER]}, {"sha": BETA["res"]}]
        read_pins.return_value = {"data": pins["data"]}
        _, reason = observe(CONFIG, refs, report, quick=True, beta=BETA)
        assert "dependency pins" in reason
    assert not _run_receipt([{**run, "key": "pr-937"}], BETA_SERVER)
    assert not _run_receipt([{**run, "behRevision": BEH["head"]}], BETA_SERVER)
    assert not _run_receipt([{**run, "resRevision": RES["head"][:7]}], BETA_SERVER)
    exact = _run_receipt([{**run, "behRevision": BETA["beh"], "resRevision": BETA_SERVER["resRevision"]}], BETA_SERVER)
    assert exact["coverage"] == "pack revisions"
