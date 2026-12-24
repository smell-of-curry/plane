# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

from unittest.mock import Mock

import pytest

from plane.teamqa import connectors, tree_diff

pytestmark = pytest.mark.unit

CONFIG = {"owner": "team", "repositories": {"beh": "behavior", "res": "resources"}}
BEFORE = "a" * 40
AFTER = "b" * 40
OLD = "c" * 40
NEW = "d" * 40
SHARED = "e" * 40
FILE = "f" * 40


def _row(name, sha=FILE, mode="100644", kind="blob"):
    return {"path": name, "sha": sha, "mode": mode, "type": kind}


def _dir(name, sha):
    return _row(name, sha, "040000", "tree")


def _tree(sha, *rows):
    return {"sha": sha, "tree": list(rows), "total_count": len(rows), "page": 1, "truncated": False}


def _page(sha, page, count, *rows):
    return _tree(sha, *rows) | {"total_count": count, "page": page, "truncated": True}


@pytest.fixture
def fetch(monkeypatch):
    mock = Mock()
    monkeypatch.setattr(connectors, "_json", mock)
    return mock


def test_compares_installed_paths_and_skips_unchanged_subtrees(fetch):
    trees = {
        BEFORE: _tree(BEFORE, _dir("src", OLD), _dir("textures", SHARED), _row("tool"), _row("removed")),
        AFTER: _tree(AFTER, _dir("src", NEW), _dir("textures", SHARED), _row("tool", mode="100755"), _row("added")),
        OLD: _tree(OLD, _row("data", "1" * 40, "160000", "commit"), _row("form.ts"), _row("old.ts"), _row("same")),
        NEW: _tree(
            NEW, _row("data", "2" * 40, "160000", "commit"), _row("form.ts", "3" * 40), _row("new.ts"), _row("same")
        ),
    }
    client = object()
    fetch.side_effect = lambda _, service, path: trees[path.rsplit("/", 1)[1].split("?")[0]]
    assert tree_diff.changed_paths(client, CONFIG, "beh", BEFORE, AFTER) == {
        "added",
        "removed",
        "tool",
        "src/data",
        "src/form.ts",
        "src/old.ts",
        "src/new.ts",
    }
    assert fetch.call_count == 4
    assert {call.args for call in fetch.call_args_list} == {
        (client, "FORGEJO", f"/api/v1/repos/team/behavior/git/trees/{sha}?per_page=1000&page=1") for sha in trees
    }


def test_moved_directory_reuses_tree_and_expands_both_paths(fetch):
    trees = {
        BEFORE: _tree(BEFORE, _dir("old", SHARED), _row("new", mode="120000")),
        AFTER: _tree(AFTER, _dir("new", SHARED), _row("old")),
        SHARED: _tree(SHARED, _dir("nested", NEW)),
        NEW: _tree(NEW, _row("Café.txt")),
    }
    fetch.side_effect = lambda _, service, path: trees[path.rsplit("/", 1)[1].split("?")[0]]
    assert tree_diff.changed_paths(None, CONFIG, "res", BEFORE, AFTER) == {
        "old",
        "new",
        "old/nested/Café.txt",
        "new/nested/Café.txt",
    }
    assert fetch.call_count == 4
    assert all(call.args[2].startswith("/api/v1/repos/team/resources/git/trees/") for call in fetch.call_args_list)


def test_identical_commits_and_different_commits_with_identical_contents(fetch):
    assert tree_diff.changed_paths(None, CONFIG, "beh", BEFORE, BEFORE) == set()
    fetch.assert_not_called()
    fetch.side_effect = [_tree(sha, _dir("unchanged", SHARED)) for sha in (BEFORE, AFTER)]
    assert tree_diff.changed_paths(None, CONFIG, "beh", BEFORE, AFTER) == set()
    assert fetch.call_count == 2


@pytest.mark.parametrize(
    "config,role,before,after",
    [
        (CONFIG, "other", BEFORE, AFTER),
        ({"owner": "../other", "repositories": {"beh": "behavior"}}, "beh", BEFORE, AFTER),
        ({"owner": "team", "repositories": {"beh": "a/b"}}, "beh", BEFORE, AFTER),
        (CONFIG, "beh", "main", AFTER),
        (CONFIG, "beh", BEFORE, "a" * 7),
        (CONFIG, "beh", None, None),
        (CONFIG, "beh", "0" * 40, AFTER),
    ],
)
def test_invalid_inputs_never_reach_forgejo(fetch, config, role, before, after):
    with pytest.raises(connectors.Unavailable):
        tree_diff.changed_paths(None, config, role, before, after)
    fetch.assert_not_called()


@pytest.mark.parametrize("missing", ["sha", "tree", "truncated", "total_count", "page"])
def test_requires_complete_tree_metadata(fetch, missing):
    response = _tree(BEFORE)
    del response[missing]
    fetch.return_value = response
    with pytest.raises(connectors.Unavailable):
        tree_diff.changed_paths(None, CONFIG, "beh", BEFORE, AFTER)


@pytest.mark.parametrize(
    "fields",
    [
        {"sha": AFTER},
        {"tree": None},
        {"total_count": 2},
        {"total_count": True},
        {"truncated": True},
        {"truncated": 0},
        {"page": 2},
    ],
)
def test_rejects_inconsistent_first_page(fetch, fields):
    fetch.return_value = _tree(BEFORE, _row("file")) | fields
    with pytest.raises(connectors.Unavailable):
        tree_diff.changed_paths(None, CONFIG, "beh", BEFORE, AFTER)


@pytest.mark.parametrize("last_truncated", [False, True])
def test_follows_server_page_size_through_the_exact_total(fetch, last_truncated):
    fetch.side_effect = [
        _tree(BEFORE, _row("same")),
        _page(AFTER, 1, 5, _row("a"), _row("b")),
        _page(AFTER, 2, 5, _row("same"), _row("c")),
        _page(AFTER, 3, 5, _dir("src", NEW)) | {"truncated": last_truncated},
        _tree(NEW, _row("final.ts")),
    ]
    assert tree_diff.changed_paths(None, CONFIG, "beh", BEFORE, AFTER) == {"a", "b", "c", "src/final.ts"}
    assert [call.args[2].rsplit("/", 1)[1] for call in fetch.call_args_list] == [
        f"{BEFORE}?per_page=1000&page=1",
        f"{AFTER}?per_page=1000&page=1",
        f"{AFTER}?per_page=1000&page=2",
        f"{AFTER}?per_page=1000&page=3",
        f"{NEW}?per_page=1000&page=1",
    ]


@pytest.mark.parametrize(
    "second",
    [
        _page(BEFORE, 2, 5, _row("c"), _row("d")),
        _page(AFTER, 1, 5, _row("c"), _row("d")),
        _page(AFTER, 3, 5, _row("e")),
        _page(AFTER, 2, 4, _row("c"), _row("d")),
        _page(AFTER, 2, 5, _row("b"), _row("d")),
        _page(AFTER, 2, 5, _row("c"), _row("d")) | {"truncated": False},
        _page(AFTER, 2, 5, _row("c"), _row("d")) | {"page": None},
        _page(AFTER, 2, 5, _row("c"), _row("d"), _row("e")),
        _page(AFTER, 2, 5, _row("c")),
        _page(AFTER, 2, 5),
    ],
)
def test_rejects_partial_repeated_or_mismatched_pages(fetch, second):
    fetch.side_effect = [_tree(BEFORE), _page(AFTER, 1, 5, _row("a"), _row("b")), second]
    with pytest.raises(connectors.Unavailable):
        tree_diff.changed_paths(None, CONFIG, "beh", BEFORE, AFTER)


def test_each_page_consumes_the_shared_request_budget(fetch, monkeypatch):
    monkeypatch.setattr(tree_diff, "MAX_TREE_REQUESTS", 3)
    fetch.side_effect = [_tree(BEFORE), _page(AFTER, 1, 3, _row("a")), _page(AFTER, 2, 3, _row("b"))]
    with pytest.raises(connectors.Unavailable, match="limits"):
        tree_diff.changed_paths(None, CONFIG, "beh", BEFORE, AFTER)
    assert fetch.call_count == 3


def test_full_final_page_needs_no_extra_read(fetch):
    fetch.side_effect = [
        _page(BEFORE, 1, 4, _row("a"), _row("b")),
        _page(BEFORE, 2, 4, _row("c"), _row("d")),
        _tree(AFTER),
    ]
    assert tree_diff.changed_paths(None, CONFIG, "beh", BEFORE, AFTER) == {"a", "b", "c", "d"}
    assert fetch.call_count == 3


@pytest.mark.parametrize(
    "row",
    [
        None,
        {},
        _row("duplicate"),
        _row(".."),
        _row("nested/file"),
        _row("bad\x00name"),
        _row("invalid", sha="abc"),
        _row("invalid", mode="040000"),
        _row("invalid", kind="commit"),
        _row("invalid", mode=[]),
    ],
)
def test_bad_nested_entry_never_returns_partial_paths(fetch, row):
    fetch.side_effect = [
        _tree(BEFORE, _row("already-seen")),
        _tree(AFTER, _dir("src", NEW)),
        _tree(NEW, _row("duplicate"), row),
    ]
    with pytest.raises(connectors.Unavailable) as error:
        tree_diff.changed_paths(None, CONFIG, "beh", BEFORE, AFTER)
    assert "already-seen" not in str(error.value)


@pytest.mark.parametrize(
    "limit", ["MAX_TREE_REQUESTS", "MAX_CHANGED_PATHS", "MAX_ENTRIES", "MAX_DEPTH", "MAX_PATH_LENGTH"]
)
def test_bounds_fail_instead_of_truncating(fetch, monkeypatch, limit):
    monkeypatch.setattr(tree_diff, limit, 2)
    fetch.side_effect = [
        _tree(BEFORE),
        _tree(AFTER, _row("a"), _row("b"), _dir("c", NEW)),
        _tree(NEW, _dir("d", OLD)),
        _tree(OLD, _dir("e", SHARED)),
        _tree(SHARED, _row("f")),
    ]
    with pytest.raises(connectors.Unavailable, match="limits"):
        tree_diff.changed_paths(None, CONFIG, "beh", BEFORE, AFTER)
    if limit == "MAX_TREE_REQUESTS":
        assert fetch.call_count == 2
