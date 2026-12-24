# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

import base64
from unittest.mock import patch

import pytest

from plane.teamqa.beta import _paths, _section, classify, compare
from plane.teamqa.connectors import Unavailable, beta_anchor, beta_matches
from plane.teamqa.preview import installed_beta


pytestmark = pytest.mark.unit
OLD = {"beh": "a" * 40, "res": "b" * 40, "deployed": "2026-12-24T10:00:00Z"}
CONFIG = {
    "owner": "demo",
    "repositories": {"beh": "code", "res": "pack", "data": "data"},
    "beta_reviews": {"issue": {**OLD, "follow_main": True}},
    "beta_policy": {
        "areas": {"roles": ["beh:src/roles*"], "shops": ["data:shops/*"], "combat": ["pin:showdown"]},
        "checks": {},
        "ignore": ["beh:tests/*"],
    },
}
ROW = {
    "type": "beta",
    "name": "BETA",
    "status": "running",
    "updatedAt": "2026-12-24T11:00:00Z",
    "branch": "main",
    "resBranch": "main",
    "behRevision": "c" * 40,
    "resRevision": "b" * 7,
}
REFS = [("beh", 2), ("res", 1)]
MERGE = {"number": 4, "merged": True, "merge_commit_sha": "c" * 40, "base": {"ref": "main"}}


@pytest.mark.parametrize(
    "change",
    [
        {"branch": "feature"},
        {"status": "starting"},
        {"resBranch": None},
        {"name": "PR-12"},
        {"behRevision": None},
        {"resRevision": "3.4.5"},
        {"updatedAt": OLD["deployed"]},
        {"updatedAt": "2026-12-23T12:00:00Z"},
    ],
)
def test_only_complete_running_and_fresh_main_deployments(change):
    with patch("plane.teamqa.preview._json", return_value={"servers": [{**ROW, **change}]}) as read:
        if "updatedAt" in change:
            read.side_effect = [{"servers": [{**ROW, **change}]}, {"sha": OLD["res"]}]
        with pytest.raises(Unavailable):
            installed_beta(None, CONFIG, REFS, OLD, OLD)


@pytest.mark.parametrize(
    "change",
    [
        {"number": True},
        {"merged": False},
        {"merge_commit_sha": "d" * 40},
        {"base": {"ref": "develop"}},
    ],
)
def test_wrong_merge_never_moves_the_review(change):
    replies = [{"servers": [ROW]}, {"sha": OLD["res"]}, {**MERGE, **change}]
    with patch("plane.teamqa.preview._json", side_effect=replies), pytest.raises(Unavailable):
        installed_beta(None, CONFIG, REFS, OLD, OLD)


def test_tracked_build_proof_is_scoped_and_disabled_on_config_change():
    config = CONFIG
    evidence = {
        "beh": ROW["behRevision"],
        "res": OLD["res"],
        "server": "BETA",
        "beta_anchor": beta_anchor(config, OLD),
    }
    assert not beta_matches(config, "issue", evidence)
    evidence["prs"] = [
        {
            "role": k,
            "repo": config["repositories"][k],
            "state": "merged",
            "base_branch": "main",
            "merge_sha": evidence[k],
        }
        for k in ["beh", "res"]
    ]
    assert beta_matches(config, "issue", evidence)
    assert not beta_matches(config, "another", evidence)
    assert not beta_matches({**config, "owner": "other"}, "issue", evidence)
    assert not beta_matches({**config, "beta_reviews": {"issue": OLD}}, "issue", evidence)
    evidence["prs"][0]["base_branch"] = "staging"
    assert not beta_matches(config, "issue", evidence)


def test_both_sides_of_shared_changes_and_submodule_pins():
    previous = {**OLD, "pins": {"data": "e" * 40, "showdown": "x"}}
    new = {**OLD, "beh": "c" * 40, "pins": {"data": "f" * 40, "showdown": "y"}}
    with patch(
        "plane.teamqa.beta.changed_paths",
        side_effect=[{"src/data", "tests/receipt", "src/roles.py"}, set(), {"shops/items.json"}],
    ):
        changed = _paths(None, CONFIG, previous, new)
    assert classify(changed, CONFIG["beta_policy"]) == {
        "areas": ["combat", "roles", "shops"],
        "files": 4,
        "unmapped": [],
    }
    assert classify({"beh:tests/foo"}, CONFIG["beta_policy"])["areas"] == []
    assert classify({"beh:new.py"}, CONFIG["beta_policy"])["unmapped"] == ["beh:new.py"]


def test_shared_file_is_narrowed_only_inside_unique_unchanged_boundaries():
    def file(text):
        return {"type": "file", "size": len(text), "encoding": "base64", "content": base64.b64encode(text).decode()}

    def narrow(next_file):
        with patch("plane.teamqa.beta._json", side_effect=[file(b"STARTxEND"), next_file]):
            return _section(None, CONFIG, "beh", "src/shared", "a" * 40, "b" * 40, {"start": "START", "end": "END"})

    assert narrow(file(b"STARTchangedEND"))
    assert not narrow(file(b"STARTchangedENDmore"))
    assert not narrow(file(b"STARTchangedENDEND"))
    assert not narrow(file(b"missing"))
    assert not narrow(Unavailable("moved"))


def test_another_deployment_during_the_comparison_retries_before_publishing():
    with (
        patch("plane.teamqa.beta._paths", return_value={"beh:src/roles.py"}),
        patch("plane.teamqa.beta._json", return_value={"servers": [ROW]}),
        pytest.raises(Unavailable, match="changed during"),
    ):
        compare(CONFIG, OLD, {**OLD, "installed_res": ROW["resRevision"]})
