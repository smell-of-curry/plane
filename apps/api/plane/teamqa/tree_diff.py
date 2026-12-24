# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Compare two installed revisions using complete, non-recursive Forgejo trees."""

from typing import NamedTuple

from plane.teamqa import connectors

MAX_TREE_REQUESTS = 128
MAX_CHANGED_PATHS = 4096
MAX_ENTRIES = 100_000
MAX_DEPTH = 64
MAX_PATH_LENGTH = 4096
_PAGE_SIZE = 1000

_TYPES = {"040000": "tree", "100644": "blob", "100755": "blob", "120000": "blob", "160000": "commit"}
_INCOMPLETE = "Forgejo did not return a complete tree for the installed revisions."
_TOO_LARGE = "The installed revision comparison exceeds the automatic review limits."


class _Entry(NamedTuple):
    mode: str
    sha: str


def _valid_sha(value):
    return isinstance(value, str) and connectors.SHA.fullmatch(value) is not None and value != "0" * 40


def _page(data, sha, expected_page, total, width):
    """Require consistent page boundaries even if Forgejo caps the page size."""
    if not isinstance(data, dict) or data.get("sha") != sha:
        raise connectors.Unavailable(_INCOMPLETE)
    rows = data.get("tree")
    count = data.get("total_count")
    page = data.get("page")
    truncated = data.get("truncated")
    if (
        not isinstance(rows, list)
        or not isinstance(count, int)
        or isinstance(count, bool)
        or count < 0
        or (total is not None and count != total)
        or not isinstance(page, int)
        or isinstance(page, bool)
        or page != expected_page
        or not isinstance(truncated, bool)
        or len(rows) > _PAGE_SIZE
        or (count and not rows)
    ):
        raise connectors.Unavailable(_INCOMPLETE)
    if count > MAX_ENTRIES:
        raise connectors.Unavailable(_TOO_LARGE)
    if width is None:
        width = len(rows)
    offset = (page - 1) * width
    # Forgejo can mark every page of a split tree truncated, including the last.
    # Only the exact number of distinct entries proves the directory is complete.
    if (
        len(rows) != min(width, count - offset)
        or (not truncated and offset + len(rows) < count)
        or (truncated and page == 1 and len(rows) == count)
    ):
        raise connectors.Unavailable(_INCOMPLETE)
    return rows, count, width


def _append_entries(result, rows):
    """Reject duplicate names across pages and inconsistent object metadata."""
    for row in rows:
        if not isinstance(row, dict):
            raise connectors.Unavailable(_INCOMPLETE)
        name, mode, oid = row.get("path"), row.get("mode"), row.get("sha")
        if (
            not isinstance(name, str)
            or name in ("", ".", "..")
            or "/" in name
            or "\\" in name
            or not name.isprintable()
            or name in result
            or not isinstance(mode, str)
            or mode not in _TYPES
            or row.get("type") != _TYPES[mode]
            or not _valid_sha(oid)
        ):
            raise connectors.Unavailable(_INCOMPLETE)
        result[name] = _Entry(mode, oid)


def changed_paths(client, config, role, before, after) -> set[str]:
    """Return every changed leaf path, including both sides of a rename.

    Gitlinks and symlinks are leaves. A file replaced by a directory contributes
    its original path as well as the files underneath the new directory.
    """
    if not isinstance(config, dict) or not _valid_sha(before) or not _valid_sha(after):
        raise connectors.Unavailable("The comparison requires exact installed revisions.")
    owner = config.get("owner")
    repos = config.get("repositories")
    repo = repos.get(role) if isinstance(repos, dict) and isinstance(role, str) else None
    if not all(isinstance(part, str) and connectors.SLUG.fullmatch(part) for part in (owner, role, repo)):
        raise connectors.Unavailable("The comparison requires a configured repository.")
    if before == after:
        return set()

    base = f"/api/v1/repos/{owner}/{repo}/git/trees"
    cache = {}
    changed = set()
    remaining = MAX_ENTRIES
    requests_left = MAX_TREE_REQUESTS

    def read(sha):
        nonlocal requests_left
        if sha is None:
            return {}
        if sha in cache:
            return cache[sha]
        entries = {}
        page = 1
        total = width = None
        while total is None or len(entries) < total:
            if requests_left <= 0:
                raise connectors.Unavailable(_TOO_LARGE)
            requests_left -= 1
            data = connectors._json(client, "FORGEJO", f"{base}/{sha}?per_page={_PAGE_SIZE}&page={page}")
            rows, total, width = _page(data, sha, page, total, width)
            _append_entries(entries, rows)
            page += 1
        cache[sha] = entries
        return entries

    def walk(old_sha, new_sha, prefix, depth):
        nonlocal remaining
        if depth > MAX_DEPTH:
            raise connectors.Unavailable(_TOO_LARGE)
        old, new = read(old_sha), read(new_sha)
        # A single cached tree may occur under many names. Bound work as well as I/O.
        remaining -= len(old) + len(new)
        if remaining < 0:
            raise connectors.Unavailable(_TOO_LARGE)
        for name in sorted(old.keys() | new.keys()):
            left, right = old.get(name), new.get(name)
            if left == right:
                continue
            path = prefix + name
            if len(path) > MAX_PATH_LENGTH:
                raise connectors.Unavailable(_TOO_LARGE)
            old_tree = left.sha if left and left.mode == "040000" else None
            new_tree = right.sha if right and right.mode == "040000" else None
            if (left and not old_tree) or (right and not new_tree):
                changed.add(path)
                if len(changed) > MAX_CHANGED_PATHS:
                    raise connectors.Unavailable(_TOO_LARGE)
            if old_tree or new_tree:
                walk(old_tree, new_tree, path + "/", depth + 1)

    walk(before, after, "", 0)
    return changed
