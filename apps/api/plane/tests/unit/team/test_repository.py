# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Regression coverage for the scoped Forgejo repository adapter."""

import base64
import json
import os
from urllib.parse import parse_qs, urlsplit
from uuid import NAMESPACE_URL, uuid4, uuid5

import pytest

from plane.team.repository import AUTOMATED, BRANCH, RepositoryError, create_draft, read_repository

pytestmark = pytest.mark.unit

OWNER = "sample"
BEH = "sample-beh"
RES = "sample-res"
BASE = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
HEAD = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
BLOB = "cccccccccccccccccccccccccccccccccccccccc"
BLOB2 = "dddddddddddddddddddddddddddddddddddddddd"
READ_TOKEN = "qa-read-token-value"
WRITE_TOKEN = "draft-writer-token-value"
PERSONAL = "personal-token-must-not-be-used"
FORGE = "https://git.example.com"


class Reply:
    def __init__(self, status, payload=None):
        self.status_code = status
        if payload is None:
            self.content = b""
        elif isinstance(payload, (bytes, bytearray)):
            self.content = bytes(payload)
        else:
            self.content = json.dumps(payload).encode()


class FakeClient:
    def __init__(self, forge):
        self.forge = forge

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def request(self, method, url, headers=None, json=None):
        return self.forge.handle(method, url, headers or {}, json)


class FakeForge:
    def __init__(self):
        self.calls = []
        self.default = "main"
        self.private = True  # bool or {repo_slug: bool}
        self.tip = BASE
        self.branch = None
        self.branch_sha = None
        self.files = {("main", "src/app.py"): ("print('ok')\n", BLOB)}
        self.branch_files = {}
        self.commits = []
        self.pulls = []
        self.next_pr = 7
        self.fail_next = None
        self.pr_files = [
            {"filename": "src/app.py", "sha": BLOB, "patch": "@@\n-print(1)\n+print(2)\n"},
            {"filename": ".env", "sha": BLOB2, "patch": "SECRET=1\n"},
            {"filename": "src/secret.py", "sha": BLOB2, "patch": "password = hunter2\n"},
        ]

    def handle(self, method, url, headers, body):
        parts = urlsplit(url)
        path = parts.path
        query = parse_qs(parts.query)
        auth = headers.get("Authorization", "")
        self.calls.append({"method": method, "path": path, "query": query, "auth": auth, "body": body})
        if self.fail_next:
            status, payload = self.fail_next
            self.fail_next = None
            return Reply(status, payload)
        if auth not in (f"token {READ_TOKEN}", f"token {WRITE_TOKEN}"):
            return Reply(401, {"message": "no"})
        repo_prefix = f"/api/v1/repos/{OWNER}/"
        if not path.startswith(repo_prefix):
            return Reply(404, {"message": "missing"})
        rest = path[len(repo_prefix) :]
        repo, _, tail = rest.partition("/")
        if repo not in (BEH, RES):
            return Reply(404, {"message": "missing"})
        if method != "GET" and auth != f"token {WRITE_TOKEN}":
            return Reply(403, {"message": "read token cannot write"})
        if method == "GET" and auth != f"token {READ_TOKEN}":
            return Reply(403, {"message": "writer token is write only"})
        return self._route(method, repo, tail, query, body)

    def _route(self, method, repo, tail, query, body):
        if method == "GET" and tail == "":
            private = self.private[repo] if isinstance(self.private, dict) else self.private
            return Reply(200, {"default_branch": self.default, "full_name": f"{OWNER}/{repo}", "private": private})
        if method == "GET" and tail == f"branches/{self.default}":
            return Reply(200, {"name": self.default, "commit": {"id": self.tip}})
        if method == "GET" and tail.startswith("branches/"):
            name = tail.split("/", 1)[1]
            if name == self.default:
                return Reply(200, {"name": name, "commit": {"id": self.tip}})
            if self.branch == name:
                return Reply(200, {"name": name, "commit": {"id": self.branch_sha}})
            return Reply(404, {"message": "missing"})
        if method == "GET" and tail.startswith("git/commits/"):
            sha = tail.rsplit("/", 1)[-1]
            if sha in (BASE, HEAD, self.tip, self.branch_sha):
                return Reply(200, {"sha": sha})
            return Reply(404, {"message": "missing"})
        if method == "GET" and tail.startswith("contents"):
            return self._contents(tail, query)
        if method == "GET" and tail.startswith("commits"):
            return Reply(200, self.commits)
        if method == "GET" and tail == "pulls":
            return Reply(200, self.pulls)
        if method == "GET" and tail.startswith("pulls/") and tail.endswith("/files"):
            return Reply(200, self.pr_files)
        if method == "GET" and tail.startswith("pulls/"):
            number = int(tail.split("/")[1])
            for pull in self.pulls:
                if pull["number"] == number:
                    return Reply(200, pull)
            if number == 3:
                return Reply(
                    200,
                    {
                        "number": 3,
                        "title": "WIP: review me",
                        "state": "open",
                        "draft": True,
                        "merge_base": BASE,
                        "head": {"sha": HEAD, "ref": "topic"},
                        "base": {"ref": "main"},
                    },
                )
            return Reply(404, {"message": "missing"})
        if method == "POST" and tail == "branches":
            if body.get("new_branch_name") in ("main", "master", self.default):
                return Reply(422, {"message": "no"})
            self.branch = body["new_branch_name"]
            self.branch_sha = body["old_ref_name"]
            self.branch_files = {path: value for (ref, path), value in self.files.items() if ref == "main"}
            return Reply(201, {"name": self.branch, "commit": {"id": self.branch_sha}})
        if method == "POST" and tail == "contents":
            if body.get("branch") in ("main", "master", self.default):
                return Reply(422, {"message": "no"})
            if body.get("force"):
                return Reply(422, {"message": "no"})
            for item in body.get("files") or []:
                if item.get("operation") == "delete":
                    return Reply(422, {"message": "no"})
                raw = base64.b64decode(item["content"]).decode()
                self.branch_files[item["path"]] = (raw, BLOB2)
            self.branch_sha = HEAD
            self.commits = [
                {
                    "sha": HEAD,
                    "parents": [{"sha": BASE}],
                    "commit": {"message": body.get("message", "")},
                },
                {"sha": BASE, "parents": [], "commit": {"message": "base"}},
            ]
            return Reply(201, {"commit": {"sha": HEAD}})
        if method == "POST" and tail == "pulls":
            pull = {
                "number": self.next_pr,
                "title": body["title"],
                "body": body["body"],
                "state": "open",
                "draft": True,
                "merged": False,
                "head": {"sha": self.branch_sha, "ref": body["head"]},
                "base": {"ref": body["base"]},
            }
            self.pulls.append(pull)
            return Reply(201, pull)
        return Reply(404, {"message": f"unhandled {method} {tail}"})

    def _contents(self, tail, query):
        ref = (query.get("ref") or [self.tip])[0]
        path = ""
        if tail.startswith("contents/"):
            path = tail[len("contents/") :]
        store = self.branch_files if ref in (self.branch, self.branch_sha, HEAD) and self.branch else None
        if store is None:
            files = {name: value for (branch, name), value in self.files.items() if branch == "main"}
        else:
            files = store
        if path == "src":
            listing = []
            for name, (content, sha) in files.items():
                if name.startswith("src/"):
                    listing.append({"name": name.split("/", 1)[1], "path": name, "type": "file", "sha": sha})
            listing.append({"name": ".env", "path": "src/.env", "type": "file", "sha": BLOB})
            listing.append({"name": "link", "path": "src/link", "type": "symlink", "sha": BLOB})
            listing.append({"name": "docs", "path": "docs/readme.md", "type": "file", "sha": BLOB})
            return Reply(200, listing)
        if path in files:
            content, sha = files[path]
            return Reply(
                200,
                {
                    "type": "file",
                    "encoding": "base64",
                    "content": base64.b64encode(content.encode()).decode(),
                    "sha": sha,
                    "path": path,
                },
            )
        if path == "src/bin.dat":
            return Reply(
                200,
                {
                    "type": "file",
                    "encoding": "base64",
                    "content": base64.b64encode(b"\x00\x01").decode(),
                    "sha": BLOB,
                },
            )
        if path == "src/link":
            return Reply(200, {"type": "symlink", "path": path, "sha": BLOB})
        return Reply(404, {"message": "missing"})


@pytest.fixture
def project_id():
    return str(uuid4())


@pytest.fixture
def module_id():
    return str(uuid4())


@pytest.fixture
def env(monkeypatch, project_id):
    monkeypatch.setenv("TEAM_QA_FORGEJO_URL", FORGE)
    monkeypatch.setenv("TEAM_QA_FORGEJO_TOKEN", READ_TOKEN)
    monkeypatch.setenv("TEAM_REPOSITORY_WRITER_TOKEN", WRITE_TOKEN)
    monkeypatch.setenv("FORGEJO_TOKEN", PERSONAL)
    monkeypatch.setenv("GITHUB_TOKEN", PERSONAL)
    monkeypatch.setenv(
        "TEAM_QA_PROJECTS",
        json.dumps(
            {
                project_id: {
                    "owner": OWNER,
                    "repositories": {"beh": BEH, "res": RES},
                    "drafts": True,
                    "allowed_paths": {"beh": ["src"], "res": ["packs"]},
                }
            }
        ),
    )
    return project_id


@pytest.fixture
def forge(monkeypatch):
    fake = FakeForge()
    monkeypatch.setattr("plane.team.repository.httpx.Client", lambda **kwargs: FakeClient(fake))
    return fake


def allow():
    return True


def deny():
    return False


def test_read_file_returns_source_and_full_shas(env, forge):
    result = read_repository(env, {"repo": "beh", "path": "src/app.py"}, allow)
    assert result["kind"] == "file"
    assert result["source"] == "print('ok')\n"
    assert result["ref"] == BASE
    assert result["sha"] == BLOB
    assert all(call["auth"] == f"token {READ_TOKEN}" for call in forge.calls)
    assert all(PERSONAL not in call["auth"] for call in forge.calls)


def test_read_uses_exact_sha_and_lists_only_allowed_names(env, forge):
    result = read_repository(env, {"repo": "beh", "path": "src", "ref": BASE}, allow)
    names = {row["name"] for row in result["entries"]}
    assert result["kind"] == "dir"
    assert result["ref"] == BASE
    assert "app.py" in names
    assert ".env" not in names
    assert "link" not in names
    assert "docs" not in names


def test_read_pr_returns_bounded_patches_and_head_sha(env, forge):
    result = read_repository(env, {"repo": "beh", "pr": 3}, allow)
    assert result["ref"] == HEAD
    assert result["pr"] == 3
    assert [row["path"] for row in result["files"]] == ["src/app.py"]
    assert "print(2)" in result["files"][0]["patch"]


def test_read_strips_sensitive_links(env, forge):
    forge.files[("main", "src/app.py")] = ("see https://git.example.com/x?token=abc\n", BLOB)
    result = read_repository(env, {"repo": "beh", "path": "src/app.py", "ref": BASE}, allow)
    assert "token=abc" not in result["source"]
    assert "[link omitted]" in result["source"]


@pytest.mark.parametrize("path", ["src/.env", ".git/config", "ops/deploy.sh", "src/../.env", "/etc/passwd"])
def test_read_rejects_private_and_out_of_scope_paths(env, forge, path):
    with pytest.raises(RepositoryError):
        read_repository(env, {"repo": "beh", "path": path, "ref": BASE}, allow)


def test_read_rejects_binary_symlink_and_secret_source(env, forge):
    forge.files[("main", "src/config.py")] = ("api_key = abcd\n", BLOB)
    with pytest.raises(RepositoryError):
        read_repository(env, {"repo": "beh", "path": "src/bin.dat", "ref": BASE}, allow)
    with pytest.raises(RepositoryError):
        read_repository(env, {"repo": "beh", "path": "src/link", "ref": BASE}, allow)
    with pytest.raises(RepositoryError):
        read_repository(env, {"repo": "beh", "path": "src/config.py", "ref": BASE}, allow)


def test_authorize_false_makes_no_http(env, forge):
    with pytest.raises(RepositoryError):
        read_repository(env, {"repo": "beh", "path": "src/app.py"}, deny)
    assert forge.calls == []


def test_authorize_runs_before_each_http(env, forge):
    seen = {"n": 0}

    def gate():
        seen["n"] += 1
        return seen["n"] < 2

    with pytest.raises(RepositoryError):
        read_repository(env, {"repo": "beh", "path": "src/app.py"}, gate)
    assert len(forge.calls) == 1


def test_missing_read_token_does_not_fall_back(env, forge, monkeypatch):
    monkeypatch.delenv("TEAM_QA_FORGEJO_TOKEN")
    with pytest.raises(RepositoryError):
        read_repository(env, {"repo": "beh", "path": "src/app.py"}, allow)
    assert forge.calls == []


def test_missing_allowed_paths_fails_closed(env, forge, monkeypatch, project_id):
    monkeypatch.setenv(
        "TEAM_QA_PROJECTS",
        json.dumps({project_id: {"owner": OWNER, "repositories": {"beh": BEH, "res": RES}, "drafts": True}}),
    )
    with pytest.raises(RepositoryError):
        read_repository(env, {"repo": "beh", "path": "src/app.py"}, allow)


def test_upstream_error_hides_body(env, forge):
    forge.fail_next = (500, {"message": "token=leak-this-body"})
    with pytest.raises(RepositoryError) as caught:
        read_repository(env, {"repo": "beh", "path": "src/app.py"}, allow)
    assert "leak-this-body" not in str(caught.value)
    assert READ_TOKEN not in str(caught.value)


def _draft(module_id, **overrides):
    action = {
        "repo": "beh",
        "base": BASE,
        "title": "Add spawn check",
        "summary": "Automated coding draft.",
        "files": [{"path": "src/app.py", "content": "print('draft')\n", "sha": BLOB}],
    }
    action.update(overrides)
    return action


def test_public_requires_opt_in_and_omits_internal_references(env, forge, module_id, monkeypatch):
    forge.private = False
    action = _draft(module_id, title="Private plan", summary="Internal discussion")
    with pytest.raises(RepositoryError, match="explicit"):
        create_draft(env, module_id, action, allow)
    assert not forge.branch
    projects = json.loads(os.environ["TEAM_QA_PROJECTS"])
    projects[str(env)]["public_drafts"] = ["beh"]
    monkeypatch.setenv("TEAM_QA_PROJECTS", json.dumps(projects))
    pseudonym = str(uuid5(NAMESPACE_URL, f"{OWNER}/{BEH}/{module_id}"))
    result = create_draft(env, module_id, action, allow)
    assert result["branch"] == f"feature/module-{pseudonym}"
    payload = json.dumps([c["body"] for c in forge.calls if c["method"] == "POST"])
    assert str(env) not in payload and str(module_id) not in payload
    assert "Private plan" not in payload and "Internal discussion" not in payload
    pull = forge.pulls[0]
    assert pull["title"].startswith("WIP: Review changes to app.py")
    assert "Internal discussion" not in pull["body"]
    assert create_draft(env, module_id, action, allow) == result
    assert len(forge.pulls) == 1


def test_unverified_visibility_cannot_write(env, forge, module_id):
    forge.private = None
    with pytest.raises(RepositoryError, match="visibility"):
        create_draft(env, module_id, _draft(module_id), allow)
    assert not forge.branch


def test_create_draft_writes_dedicated_branch_and_wip_pr(env, forge, module_id):
    result = create_draft(env, module_id, _draft(module_id), allow)
    branch = f"feature/module-{module_id}"
    assert result == {"pr_url": f"{FORGE}/{OWNER}/{BEH}/pulls/7", "branch": branch, "revision": HEAD}
    methods = [(call["method"], call["path"], call["auth"]) for call in forge.calls]
    assert ("POST", f"/api/v1/repos/{OWNER}/{BEH}/branches", f"token {WRITE_TOKEN}") in methods
    assert ("POST", f"/api/v1/repos/{OWNER}/{BEH}/contents", f"token {WRITE_TOKEN}") in methods
    assert ("POST", f"/api/v1/repos/{OWNER}/{BEH}/pulls", f"token {WRITE_TOKEN}") in methods
    assert all(call["auth"] == f"token {READ_TOKEN}" for call in forge.calls if call["method"] == "GET")
    pull = forge.pulls[0]
    assert pull["title"].startswith("WIP:")
    assert "automatically" in pull["body"]
    assert pull["head"]["ref"] == branch
    contents = next(
        call["body"] for call in forge.calls if call["path"].endswith("/contents") and call["method"] == "POST"
    )
    assert contents["branch"] == branch
    assert contents["message"].startswith(AUTOMATED)
    assert all(item["operation"] != "delete" for item in contents["files"])
    assert "force" not in contents


def test_create_draft_replay_does_not_commit_again(env, forge, module_id):
    first = create_draft(env, module_id, _draft(module_id), allow)
    posts = [call for call in forge.calls if call["method"] == "POST"]
    second = create_draft(env, module_id, _draft(module_id), allow)
    later = [call for call in forge.calls if call["method"] == "POST"]
    assert first == second
    assert later == posts


def test_create_draft_refuses_human_commits(env, forge, module_id):
    branch = f"feature/module-{module_id}"
    forge.branch = branch
    forge.branch_sha = HEAD
    forge.branch_files = {"src/app.py": ("print('human')\n", BLOB2)}
    forge.commits = [
        {"sha": HEAD, "parents": [{"sha": BASE}], "commit": {"message": "manual fix"}},
        {"sha": BASE, "parents": [], "commit": {"message": "base"}},
    ]
    with pytest.raises(RepositoryError):
        create_draft(env, module_id, _draft(module_id), allow)
    assert not any(call["method"] == "POST" for call in forge.calls)


def test_create_draft_requires_drafts_flag_and_writer_token(env, forge, module_id, monkeypatch, project_id):
    monkeypatch.setenv(
        "TEAM_QA_PROJECTS",
        json.dumps(
            {
                project_id: {
                    "owner": OWNER,
                    "repositories": {"beh": BEH, "res": RES},
                    "allowed_paths": {"beh": ["src"], "res": ["packs"]},
                }
            }
        ),
    )
    with pytest.raises(RepositoryError):
        create_draft(env, module_id, _draft(module_id), allow)
    monkeypatch.setenv(
        "TEAM_QA_PROJECTS",
        json.dumps(
            {
                project_id: {
                    "owner": OWNER,
                    "repositories": {"beh": BEH, "res": RES},
                    "drafts": True,
                    "allowed_paths": {"beh": ["src"], "res": ["packs"]},
                }
            }
        ),
    )
    monkeypatch.delenv("TEAM_REPOSITORY_WRITER_TOKEN")
    with pytest.raises(RepositoryError):
        create_draft(env, module_id, _draft(module_id), allow)
    assert not any(call["method"] == "POST" for call in forge.calls)


def test_create_draft_rechecks_permission_before_write(env, forge, module_id):
    seen = {"n": 0}

    def gate():
        seen["n"] += 1
        return seen["n"] <= 3

    with pytest.raises(RepositoryError):
        create_draft(env, module_id, _draft(module_id), gate)
    assert not any(call["method"] == "POST" for call in forge.calls)
    assert len(forge.calls) == 3


@pytest.mark.parametrize(
    "files",
    [
        [{"path": "src/app.py", "content": "x", "operation": "delete"}],
        [{"path": ".github/workflows/ci.yml", "content": "x"}],
        [{"path": "ops/deploy.sh", "content": "x"}],
        [{"path": "src/.env", "content": "TOKEN=1"}],
    ],
)
def test_create_draft_rejects_disallowed_files(env, forge, module_id, files):
    with pytest.raises(RepositoryError):
        create_draft(env, module_id, _draft(module_id, files=files), allow)
    assert forge.calls == []


def test_paired_repos_reuse_same_branch_name(env, forge, module_id):
    forge.files[("main", "packs/a.json")] = ("{}\n", BLOB)
    first = create_draft(env, module_id, _draft(module_id), allow)
    forge.branch = None
    forge.branch_sha = None
    forge.pulls = []
    forge.commits = []
    second = create_draft(
        env,
        module_id,
        _draft(module_id, repo="res", files=[{"path": "packs/a.json", "content": '{"ok":true}\n', "sha": BLOB}]),
        allow,
    )
    assert first["branch"] == second["branch"] == f"feature/module-{module_id}"
    assert first["pr_url"] != second["pr_url"]


def test_paired_public_draft_repos_share_stable_branch_and_public_metadata(env, forge, module_id, monkeypatch):
    """Private BEH and public RES must use one pseudonym branch when public drafts are enabled."""
    forge.files[("main", "packs/a.json")] = ("{}\n", BLOB)
    forge.private = {BEH: True, RES: False}
    projects = json.loads(os.environ["TEAM_QA_PROJECTS"])
    projects[str(env)]["public_drafts"] = ["res"]
    monkeypatch.setenv("TEAM_QA_PROJECTS", json.dumps(projects))
    pseudonym = str(uuid5(NAMESPACE_URL, f"{OWNER}/{RES}/{module_id}"))
    first = create_draft(env, module_id, _draft(module_id), allow)
    assert first["branch"] == f"feature/module-{pseudonym}"
    assert module_id not in first["branch"]
    forge.branch = None
    forge.branch_sha = None
    forge.pulls = []
    forge.commits = []
    res_action = _draft(
        module_id,
        repo="res",
        title="Secret title",
        summary="Secret summary",
        files=[{"path": "packs/a.json", "content": '{"ok":true}\n', "sha": BLOB}],
    )
    second = create_draft(env, module_id, res_action, allow)
    assert second["branch"] == first["branch"]
    assert second["pr_url"] != first["pr_url"]
    res_posts = [call["body"] for call in forge.calls if call["method"] == "POST" and f"/{RES}/" in call["path"]]
    payload = json.dumps(res_posts)
    assert str(module_id) not in payload and str(env) not in payload
    assert "Secret title" not in payload and "Secret summary" not in payload
    assert forge.pulls[0]["title"].startswith("WIP: Review changes to a.json")
    beh_contents = next(
        call["body"]
        for call in forge.calls
        if call["method"] == "POST" and call["path"].endswith("/contents") and BEH in call["path"]
    )
    assert beh_contents["message"] == f"{AUTOMATED}{pseudonym}"
    assert BRANCH.fullmatch(first["branch"])


def test_create_draft_never_targets_main(env, forge, module_id):
    create_draft(env, module_id, _draft(module_id), allow)
    for call in forge.calls:
        if call["method"] == "POST" and call["body"]:
            assert call["body"].get("branch") != "main"
            assert call["body"].get("new_branch_name") != "main"
            assert call["body"].get("base") != f"feature/module-{module_id}"


def test_anchor_edits_large_file_and_retries_once(env, forge, module_id):
    original = "# unchanged\n" * 3040 + "print('ok')\n"
    forge.files[("main", "src/app.py")] = (original, BLOB)
    action = _draft(module_id, files=[{
        "path": "src/app.py", "sha": BLOB, "edits": [{"before": "print('ok')", "after": "print('new')"}]
    }])
    result = create_draft(env, module_id, action, allow)
    assert forge.branch_files["src/app.py"][0] == original.replace("'ok'", "'new'")
    assert create_draft(env, module_id, action, allow) == result
    assert len(forge.pulls) == 1


@pytest.mark.parametrize("text,sha", [("missing", BLOB), ("repeat", BLOB), ("ok", HEAD), ("ok", None)])
def test_anchor_rejects_missing_ambiguous_or_unverified_source(env, forge, module_id, text, sha):
    forge.files[("main", "src/app.py")] = ("repeat repeat ok", BLOB)
    with pytest.raises(RepositoryError):
        create_draft(env, module_id, _draft(module_id, files=[{
            "path": "src/app.py", "sha": sha, "edits": [{"before": text, "after": "new"}],
        }]), allow)
    assert not forge.branch


def test_in_flight_legacy_draft_does_not_fork_on_retry(env, forge, module_id):
    forge.branch = f"team/module-{module_id}"
    forge.branch_sha = BASE
    forge.branch_files = {"src/app.py": ("print('ok')\n", BLOB)}
    result = create_draft(env, module_id, _draft(module_id), allow)
    assert result["branch"] == f"team/module-{module_id}"
    assert not any(c["method"] == "POST" and c["path"].endswith("/branches") for c in forge.calls)


def test_review_recovers_counts_only_patch_at_pinned_revisions(env, forge):
    forge.pr_files = [
        {"filename": "src/app.py", "status": "changed", "additions": 1},
        {"filename": "ops/private.py", "status": "changed"},
    ]
    forge.branch = "feature/sample"
    forge.branch_sha = HEAD
    forge.branch_files = {"src/app.py": ("print('verified')\n", BLOB2)}
    result = read_repository(env, {"repo": "beh", "pr": 3}, allow)
    assert len(result["files"]) == 1
    assert "-print('ok')" in result["files"][0]["patch"]
    assert "+print('verified')" in result["files"][0]["patch"]
    assert not result["files"][0]["truncated"]
    assert all("private.py" not in call["path"] for call in forge.calls)
    forge.branch_files["src/app.py"] = ("password = hidden\n", BLOB2)
    hidden = read_repository(env, {"repo": "beh", "pr": 3}, allow)["files"][0]
    assert hidden["truncated"] and not hidden["patch"]


@pytest.mark.parametrize(
    "entry",
    [
        {"type": "submodule", "sha": BLOB},
        {"type": "symlink", "target": "private"},
        [{"type": "file", "name": "private"}],
        {"type": "file", "sha": BLOB, "encoding": "base64", "content": "AA=="},
    ],
)
def test_review_continues_past_non_text_changes_without_following_targets(env, forge, monkeypatch, entry):
    original = forge._contents

    def mixed(path, query):
        if path.endswith("src/data"):
            return Reply(200, entry)
        return original(path, query)

    monkeypatch.setattr(forge, "_contents", mixed)
    forge.pr_files = [
        {"filename": "src/data", "status": "changed"},
        {"filename": "src/app.py", "status": "changed"},
    ]
    forge.branch = "feature/sample"
    forge.branch_sha = HEAD
    forge.branch_files = {"src/app.py": ("print('verified')\n", BLOB2)}
    missing, code = read_repository(env, {"repo": "beh", "pr": 3}, allow)["files"]
    assert missing["truncated"] and not missing["patch"]
    assert "+print('verified')" in code["patch"]
    assert not any("private" in call["path"] for call in forge.calls)
