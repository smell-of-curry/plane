# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Narrow Forgejo adapter for scoped engineer and reviewer repository access.

Reads use TEAM_QA_FORGEJO_URL and TEAM_QA_FORGEJO_TOKEN. Draft writes use
TEAM_REPOSITORY_WRITER_TOKEN only. Personal tokens are never consulted.

Limitations:
- Forgejo/Gitea HTTP API only; this module does not clone or run git.
- Path allowlists, drafts:true, and token presence are required; missing
  policy fails closed.
- Secret detection is heuristic. Unknown secret formats can still pass.
- Replay compares current file bytes. Concurrent writers can still race.
- Draft pull requests target the repository default branch by name.
- This adapter never merges, deletes files, force-pushes, or writes main.
- Public repositories require a separate explicit opt-in per repository.
"""

import base64
import difflib
import json
import os
import re
from urllib.parse import quote
from uuid import NAMESPACE_URL, UUID, uuid5

import httpx

from plane.teamqa.connectors import SHA, SLUG, Unavailable, origin

BRANCH = re.compile(r"(?:feature|team)/module-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
REF = re.compile(r"[A-Za-z0-9._/-]{1,200}")
AUTOMATED = "team: automated draft for module "
MAX_BODY = 1024 * 1024
MAX_PATH = 200
MAX_LIST = 80
MAX_SOURCE = 48 * 1024
MAX_PATCH = 6 * 1024
MAX_PR_FILES = 40
MAX_DRAFT_FILES = 12
MAX_FILE = 32 * 1024
MAX_DRAFT = 128 * 1024
MAX_TITLE = 120
MAX_SUMMARY = 2000
MAX_COMMITS = 30
TIMEOUT = httpx.Timeout(12, connect=3)

DENIED_NAMES = {
    ".git",
    ".github",
    ".gitea",
    ".forgejo",
    ".woodpecker",
    ".circleci",
    ".gitlab",
    ".drone.yml",
    ".gitlab-ci.yml",
    "jenkinsfile",
    "azure-pipelines.yml",
    ".npmrc",
    ".pypirc",
    ".netrc",
    "id_rsa",
    "id_ed25519",
    "credentials",
    "secrets",
}
DENIED_SUFFIX = (".pem", ".key", ".p12", ".pfx", ".keystore", ".env", ".token")
DENIED_PREFIX_DIR = (
    "ops/",
    "infra/",
    "deploy/",
    "deployment/",
    "ansible/",
    "terraform/",
    "k8s/",
    "kubernetes/",
    "helm/",
    "systemd/",
    ".git/",
    ".github/",
    ".gitea/",
    ".forgejo/",
)
SECRET_MARK = re.compile(
    r"(BEGIN (?:RSA |OPENSSH |EC )?PRIVATE KEY|AKIA[0-9A-Z]{16}|"
    r"(?:api[_-]?key|secret|password|token)\s*[:=]\s*\S+)",
    re.I,
)
LINK = re.compile(r"(?:https?://|[?&](?:t|token|access_token|key)=)\S+", re.I)


class RepositoryError(Exception):
    """User-safe details only. Upstream bodies, headers and tokens stay out."""


def read_repository(project_id, action, authorize):
    """Return bounded names, snippets or source plus the full commit SHA."""
    _callable(authorize)
    config, repo_key, repo = _scope(project_id, action)
    client_args = _client()
    with httpx.Client(**client_args) as client:
        token = _read_token()
        if action.get("pr") is not None:
            return _read_pr(client, config, repo_key, repo, action, authorize, token)
        return _read_path(client, config, repo_key, repo, action, authorize, token)


def create_draft(project_id, module_id, action, authorize):
    """Create or replay one automated draft branch and WIP pull request."""
    _callable(authorize)
    config, repo_key, repo = _scope(project_id, action, write=True)
    module = _uuid(module_id, "module")
    branch_module = _branch_module_id(config, module)
    base, title, summary, files = _draft_action(action, config, repo_key, authorize)
    with httpx.Client(**_client()) as client:
        read = _read_token()
        write = _write_token()
        info = _call(client, "GET", f"/api/v1/repos/{config['owner']}/{repo}", read, authorize)
        default = info.get("default_branch") if isinstance(info, dict) else None
        if not isinstance(info, dict) or not isinstance(info.get("private"), bool):
            raise RepositoryError("The repository visibility could not be verified.")
        if not info["private"]:
            public = config.get("public_drafts", [])
            if not isinstance(public, list) or repo_key not in public:
                raise RepositoryError("Public drafts require explicit project permission.")
            # No internal project references, plan excerpts or model-supplied titles in public PR metadata.
            if any(
                str(project_id) in item["content"] or module in item["content"] or LINK.search(item["content"])
                for item in files
            ):
                raise RepositoryError("Remove internal references and links before publishing a public draft.")
            title = f"Review changes to {files[0]['path'].rsplit('/', 1)[-1]}"
            summary = "Check the changed files and CI results before marking this draft ready for review."
        branch = f"feature/module-{branch_module}"
        if not _safe_ref(default) or default == branch or BRANCH.fullmatch(default):
            raise RepositoryError("The repository default branch is unavailable.")
        _call(client, "GET", f"/api/v1/repos/{config['owner']}/{repo}/git/commits/{base}", read, authorize)
        existing = _call(
            client,
            "GET",
            f"/api/v1/repos/{config['owner']}/{repo}/branches/{_quote_ref(branch)}",
            read,
            authorize,
            missing=True,
        )
        if not existing:
            # Continue an existing legacy draft on its original branch. Never fork it on replay.
            legacy = f"team/module-{branch_module}"
            existing = _call(
                client, "GET", f"/api/v1/repos/{config['owner']}/{repo}/branches/{_quote_ref(legacy)}",
                read, authorize, missing=True,
            )
            if existing:
                branch = legacy
        if existing:
            _assert_ours(client, config, repo, branch, base, authorize, read)
        else:
            _permit(authorize)
            created = _call(
                client,
                "POST",
                f"/api/v1/repos/{config['owner']}/{repo}/branches",
                write,
                authorize,
                body={"new_branch_name": branch, "old_ref_name": base},
                ok=(200, 201),
                missing=True,
            )
            if created is None:
                _assert_ours(client, config, repo, branch, base, authorize, read)
        changed = _plan_files(client, config, repo, branch, files, authorize, read)
        if changed:
            _permit(authorize)
            result = _call(
                client,
                "POST",
                f"/api/v1/repos/{config['owner']}/{repo}/contents",
                write,
                authorize,
                body={
                    "branch": branch,
                    "message": f"{AUTOMATED}{branch_module}",
                    "files": changed,
                },
                ok=(200, 201),
            )
            commit = ((result or {}).get("commit") or {}).get("sha", "")
            if not SHA.fullmatch(commit or ""):
                raise RepositoryError("The draft commit could not be verified.")
        revision = _branch_sha(client, config, repo, branch, authorize, read)
        if revision == base and changed:
            raise RepositoryError("The draft commit could not be verified.")
        _verify_files(client, config, repo, branch, files, authorize, read)
        pull = _ensure_pull(client, config, repo, branch, default, title, summary, authorize, read, write)
        _verify_pull(client, config, repo, pull, branch, default, revision, authorize, read)
        return {
            "pr_url": f"{_origin()}/{config['owner']}/{repo}/pulls/{pull}",
            "branch": branch,
            "revision": revision,
        }


def _callable(authorize):
    if not callable(authorize):
        raise RepositoryError("Repository access is not permitted.")


def _permit(authorize):
    try:
        allowed = authorize()
    except Exception as exc:
        raise RepositoryError("Repository access is not permitted.") from exc
    if allowed is not True:
        raise RepositoryError("Repository access is not permitted.")


def _safe_ref(value):
    return isinstance(value, str) and bool(REF.fullmatch(value)) and ".." not in value and not value.startswith("/")


def _quote_ref(value):
    if not _safe_ref(value):
        raise RepositoryError("The repository default branch is unavailable.")
    return quote(value, safe="/")


def _uuid(value, label):
    try:
        return str(UUID(str(value)))
    except (ValueError, TypeError, AttributeError) as exc:
        raise RepositoryError(f"Invalid {label} identifier.") from exc


def _origin():
    try:
        return origin("FORGEJO")
    except Unavailable as exc:
        raise RepositoryError("The repository connection is unavailable.") from exc


def _client():
    _origin()
    return {"timeout": TIMEOUT, "follow_redirects": False}


def _read_token():
    token = os.getenv("TEAM_QA_FORGEJO_TOKEN", "")
    if not token:
        raise RepositoryError("The repository connection needs an access token.")
    return token


def _write_token():
    token = os.getenv("TEAM_REPOSITORY_WRITER_TOKEN", "")
    if not token:
        raise RepositoryError("The draft writer connection needs an access token.")
    return token


def _project(project_id):
    try:
        settings = json.loads(os.getenv("TEAM_QA_PROJECTS", "{}"))
        project = settings.get(str(project_id), {})
        repos = project.get("repositories", {})
        paths = project.get("allowed_paths", {})
        if (
            isinstance(project, dict)
            and SLUG.fullmatch(project.get("owner", ""))
            and isinstance(repos, dict)
            and repos
            and len(set(repos.values())) == len(repos)
            and all(SLUG.fullmatch(key) and SLUG.fullmatch(value) for key, value in repos.items())
            and isinstance(paths, dict)
        ):
            return project
    except (ValueError, AttributeError, TypeError):
        pass
    raise RepositoryError("Project repository policy is unavailable.")


def _branch_module_id(config, module_uuid):
    """Stable topic id for all project repos when public drafts are configured."""
    public = config.get("public_drafts", [])
    if not isinstance(public, list) or not public:
        return module_uuid
    repos = config["repositories"]
    keys = sorted(key for key in public if key in repos)
    if not keys:
        return module_uuid
    repo_slug = repos[keys[0]]
    return str(uuid5(NAMESPACE_URL, f"{config['owner']}/{repo_slug}/{module_uuid}"))


def _scope(project_id, action, write=False):
    _uuid(project_id, "project")
    if not isinstance(action, dict):
        raise RepositoryError("Expected a repository action object.")
    config = _project(project_id)
    repo_key = action.get("repo")
    repos = config["repositories"]
    if repo_key not in repos:
        raise RepositoryError("Choose a repository configured for this project.")
    prefixes = _prefixes(config, repo_key)
    if not prefixes:
        raise RepositoryError("Project repository path policy is unavailable.")
    if write and config.get("drafts") is not True:
        raise RepositoryError("Draft pull requests are not enabled for this project.")
    return config, repo_key, repos[repo_key]


def _prefixes(config, repo_key):
    raw = (config.get("allowed_paths") or {}).get(repo_key)
    if not isinstance(raw, list) or not raw or len(raw) > 40:
        return []
    prefixes = []
    for item in raw:
        path = _clean_path(item, allow_empty=False)
        if path is None or _denied(path):
            return []
        prefixes.append(path)
    return prefixes


def _clean_path(value, allow_empty=False):
    if not isinstance(value, str):
        return None
    path = value.strip().replace("\\", "/")
    if path in ("", ".", "./"):
        return "" if allow_empty else None
    if path.startswith("/") or "\x00" in path or len(path) > MAX_PATH:
        return None
    parts = [part for part in path.split("/") if part not in ("", ".")]
    if not parts or any(part == ".." or part.startswith("~") for part in parts):
        return None
    return "/".join(parts)


def _denied(path):
    lowered = path.lower()
    if lowered in DENIED_NAMES or any(lowered.endswith(suffix) for suffix in DENIED_SUFFIX):
        return True
    if any(lowered == prefix[:-1] or lowered.startswith(prefix) for prefix in DENIED_PREFIX_DIR):
        return True
    parts = lowered.split("/")
    if any(part in DENIED_NAMES or part.startswith(".env") or part.startswith(".") for part in parts):
        return True
    name = parts[-1]
    if "credential" in name or "secret" in name or name.endswith("deploy.sh") or "deploy" in parts:
        return True
    if "publish" in parts or name.startswith("publish"):
        return True
    if name in ("dockerfile", "docker-compose.yml", "docker-compose.yaml") and any(
        part in ("ops", "infra", "deploy", "deployment") for part in parts
    ):
        return True
    return False


def _allowed(path, prefixes, directory=False):
    if path and _denied(path):
        return False
    if not path:
        return directory
    for prefix in prefixes:
        if path == prefix or path.startswith(prefix + "/"):
            return True
        if directory and (prefix == path or prefix.startswith(path + "/")):
            return True
    return False


def _safe_text(value, limit):
    if not isinstance(value, str):
        return ""
    text = LINK.sub("[link omitted]", value)
    return text[:limit]


def _secretish(text):
    return bool(SECRET_MARK.search(text or ""))


def _decode(content, encoding):
    if encoding != "base64" or not isinstance(content, str):
        raise RepositoryError("That path is unavailable.")
    try:
        raw = base64.b64decode(content, validate=False)
    except (ValueError, TypeError) as exc:
        raise RepositoryError("That path is unavailable.") from exc
    if b"\x00" in raw:
        raise RepositoryError("That path is unavailable.")
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise RepositoryError("That path is unavailable.") from exc


def _call(client, method, path, token, authorize, body=None, ok=(200,), missing=False):
    _permit(authorize)
    url = f"{_origin()}{path}"
    headers = {"Authorization": f"token {token}"}
    kwargs = {"headers": headers}
    if body is not None:
        kwargs["json"] = body
    try:
        response = client.request(method, url, **kwargs)
    except httpx.HTTPError as exc:
        raise RepositoryError("Could not reach the repository.") from exc
    raw = response.content or b""
    if len(raw) > MAX_BODY:
        raise RepositoryError("The repository response exceeded the size limit.")
    if missing and response.status_code == 404:
        return None
    if response.status_code not in ok:
        raise RepositoryError("Could not complete the repository request.")
    if not raw:
        return {}
    try:
        return json.loads(raw)
    except ValueError as exc:
        raise RepositoryError("Could not complete the repository request.") from exc


def _resolve_ref(client, config, repo, action, authorize, token):
    ref = action.get("ref")
    if ref is None:
        info = _call(client, "GET", f"/api/v1/repos/{config['owner']}/{repo}", token, authorize)
        default = info.get("default_branch") if isinstance(info, dict) else None
        if not _safe_ref(default):
            raise RepositoryError("The repository default branch is unavailable.")
        branch = _call(
            client,
            "GET",
            f"/api/v1/repos/{config['owner']}/{repo}/branches/{_quote_ref(default)}",
            token,
            authorize,
        )
        sha = ((branch or {}).get("commit") or {}).get("id") or ((branch or {}).get("commit") or {}).get("sha")
    else:
        sha = ref.lower() if isinstance(ref, str) else ""
        if not SHA.fullmatch(sha):
            raise RepositoryError("Use an exact full commit SHA.")
        _call(client, "GET", f"/api/v1/repos/{config['owner']}/{repo}/git/commits/{sha}", token, authorize)
    if not SHA.fullmatch(sha or ""):
        raise RepositoryError("The repository did not return a complete revision.")
    return sha


def _contents(client, config, repo, path, ref, authorize, token):
    suffix = f"?ref={quote(ref, safe='')}"
    loc = f"/api/v1/repos/{config['owner']}/{repo}/contents"
    if path:
        loc = f"{loc}/{quote(path, safe='/')}"
    return _call(client, "GET", f"{loc}{suffix}", token, authorize, missing=True)


def _read_path(client, config, repo_key, repo, action, authorize, token):
    prefixes = _prefixes(config, repo_key)
    path = _clean_path(action.get("path", ""), allow_empty=True)
    if path is None:
        raise RepositoryError("Use a relative repository path.")
    if path and not _allowed(path, prefixes, directory=True):
        raise RepositoryError("That path is outside the project repository scope.")
    ref = _resolve_ref(client, config, repo, action, authorize, token)
    data = _contents(client, config, repo, path, ref, authorize, token)
    if data is None:
        raise RepositoryError("That path is unavailable.")
    if isinstance(data, list):
        entries = []
        for row in data:
            if not isinstance(row, dict):
                continue
            name = row.get("name")
            child = _clean_path(row.get("path") or name or "", allow_empty=False)
            kind = row.get("type")
            if not child or kind not in ("file", "dir") or not _allowed(child, prefixes, directory=kind == "dir"):
                continue
            blob = row.get("sha") if SHA.fullmatch(str(row.get("sha") or "")) else ""
            label = name if isinstance(name, str) else child.rsplit("/", 1)[-1]
            entries.append({"name": label, "path": child, "type": kind, "sha": blob})
            if len(entries) >= MAX_LIST:
                break
        return {"repo": repo_key, "path": path, "ref": ref, "kind": "dir", "entries": entries}
    if not isinstance(data, dict) or data.get("type") != "file":
        raise RepositoryError("That path is unavailable.")
    if not _allowed(path, prefixes):
        raise RepositoryError("That path is outside the project repository scope.")
    text = _decode(data.get("content", ""), data.get("encoding"))
    if _secretish(LINK.sub("[link omitted]", text)):
        raise RepositoryError("That path is unavailable.")
    blob = data.get("sha") if SHA.fullmatch(str(data.get("sha") or "")) else ""
    source = _safe_text(text, MAX_SOURCE)
    return {
        "repo": repo_key,
        "path": path,
        "ref": ref,
        "sha": blob,
        "kind": "file",
        "source": source,
        "truncated": len(text) > MAX_SOURCE,
    }


def _missing_patch(client, config, repo, path, base, head, authorize, token):
    """Some Forgejo versions return only counts. Compare the exact same allowed path at both revisions."""
    if not isinstance(base, str) or not SHA.fullmatch(base):
        return ""
    lines = []
    for revision in (base, head):
        # A PR may also change a submodule, directory or binary asset. Leave
        # those entries explicitly incomplete without following their targets.
        # Authorization and transport errors must still stop the read.
        data = _contents(client, config, repo, path, revision, authorize, token)
        if not isinstance(data, dict) or data.get("type") != "file" or not SHA.fullmatch(str(data.get("sha"))):
            return ""
        try:
            text = _decode(data.get("content", ""), data.get("encoding"))
        except RepositoryError:
            return ""
        if len(text) > MAX_SOURCE or _secretish(text):
            return ""
        lines.append(text.splitlines(keepends=True))
    return "".join(difflib.unified_diff(*lines, fromfile="a/" + path, tofile="b/" + path))


def _read_pr(client, config, repo_key, repo, action, authorize, token):
    number = action.get("pr")
    if not isinstance(number, int) or not 1 <= number <= 10**8:
        raise RepositoryError("Use a pull request number on a configured repository.")
    prefixes = _prefixes(config, repo_key)
    pull = _call(client, "GET", f"/api/v1/repos/{config['owner']}/{repo}/pulls/{number}", token, authorize)
    if not isinstance(pull, dict) or pull.get("number") != number:
        raise RepositoryError("The pull request is unavailable.")
    head = ((pull.get("head") or {}).get("sha") or "").lower()
    if not SHA.fullmatch(head):
        raise RepositoryError("The repository did not return a complete revision.")
    if action.get("head_only") is True:
        return {"ref": head, "state": _safe_text(pull.get("state"), 16)}
    files = _call(
        client,
        "GET",
        f"/api/v1/repos/{config['owner']}/{repo}/pulls/{number}/files?limit=50",
        token,
        authorize,
    )
    rows = []
    comparisons = 0
    for item in files if isinstance(files, list) else []:
        path = _clean_path((item or {}).get("filename") or "", allow_empty=False)
        if not path or not _allowed(path, prefixes):
            continue
        patch = item.get("patch") if isinstance(item.get("patch"), str) else ""
        if not patch and item.get("status") in ("changed", "modified") and comparisons < 4:
            comparisons += 1
            patch = _missing_patch(client, config, repo, path, pull.get("merge_base"), head, authorize, token)
        if _secretish(patch) or "\x00" in patch:
            continue
        rows.append(
            {
                "path": path,
                "sha": item.get("sha") if SHA.fullmatch(str(item.get("sha") or "")) else "",
                "patch": _safe_text(patch, MAX_PATCH),
                "truncated": not patch or len(patch) > MAX_PATCH,
            }
        )
        if len(rows) >= MAX_PR_FILES:
            break
    return {
        "repo": repo_key,
        "pr": number,
        "ref": head,
        "title": _safe_text(pull.get("title"), MAX_TITLE),
        "state": _safe_text(pull.get("state"), 16),
        "draft": bool(pull.get("draft") or str(pull.get("title") or "").upper().startswith("WIP:")),
        "files": rows,
    }


def _edit_file(project_config, repo_key, base, path, sha, edits, authorize):
    """Apply small, unambiguous substitutions to the exact file the worker read."""
    if not isinstance(sha, str) or not SHA.fullmatch(sha) or not isinstance(edits, list) or not 1 <= len(edits) <= 8:
        raise RepositoryError("Supply a verified blob SHA and one to eight edits.")
    with httpx.Client(**_client()) as client:
        source = _current_file(
            client, project_config, project_config["repositories"][repo_key], path, base, authorize, _read_token()
        )
    if not source or source["sha"] != sha:
        raise RepositoryError("The draft file revision is stale.")
    text = source["content"]
    if len(text) > MAX_SOURCE or _secretish(text):
        raise RepositoryError("That path is unavailable.")
    budget = MAX_FILE
    for edit in edits:
        if (
            not isinstance(edit, dict) or not isinstance(edit.get("before"), str)
            or not isinstance(edit.get("after"), str)
        ):
            raise RepositoryError("Each edit needs before and after text.")
        before, after = edit["before"], edit["after"]
        budget -= len(before.encode()) + len(after.encode())
        if budget < 0 or not before or text.count(before) != 1 or before == after:
            raise RepositoryError("Choose a smaller, unique matching block of text.")
        text = text.replace(before, after, 1)
    if not text.strip():
        raise RepositoryError("Removing the file is not allowed.")
    return text


def _draft_action(action, config, repo_key, authorize):
    base = action.get("base")
    if not isinstance(base, str) or not SHA.fullmatch(base.lower()):
        raise RepositoryError("Use an exact full commit SHA.")
    title = action.get("title")
    summary = action.get("summary")
    files = action.get("files")
    if not isinstance(title, str) or not title.strip() or "\n" in title or len(title) > MAX_TITLE:
        raise RepositoryError("Provide a short draft title.")
    if not isinstance(summary, str) or len(summary) > MAX_SUMMARY:
        raise RepositoryError("Provide a short draft summary.")
    if _secretish(title) or _secretish(summary) or LINK.search(title) or "\r" in title:
        raise RepositoryError("Remove private data and links from the draft description.")
    if not isinstance(files, list) or not files or len(files) > MAX_DRAFT_FILES:
        raise RepositoryError("Provide a bounded list of draft files.")
    prefixes = _prefixes(config, repo_key)
    cleaned = []
    total = 0
    seen = set()
    for item in files:
        if not isinstance(item, dict) or ("content" in item) == ("edits" in item):
            raise RepositoryError("Each draft file needs a path and content.")
        if item.get("delete") or item.get("operation") == "delete":
            raise RepositoryError("Deleting files is not allowed.")
        path = _clean_path(item.get("path"), allow_empty=False)
        content = item.get("content")
        sha = item.get("sha")
        if path is None or not _allowed(path, prefixes) or path in seen:
            raise RepositoryError("That path is outside the project repository scope.")
        if "edits" in item:
            content = _edit_file(config, repo_key, base, path, sha, item["edits"], authorize)
        if not isinstance(content, str) or "\x00" in content:
            raise RepositoryError("Draft files must be text.")
        encoded = content.encode("utf-8")
        if len(encoded) > (MAX_SOURCE + MAX_FILE if "edits" in item else MAX_FILE):
            raise RepositoryError("A draft file exceeds the size limit.")
        if _secretish(content):
            raise RepositoryError("That path is unavailable.")
        if sha is not None and (not isinstance(sha, str) or not SHA.fullmatch(sha.lower())):
            raise RepositoryError("Use an exact file blob SHA.")
        total += len(encoded)
        if total > MAX_DRAFT:
            raise RepositoryError("The draft exceeds the size limit.")
        seen.add(path)
        cleaned.append({"path": path, "content": content, "sha": sha.lower() if isinstance(sha, str) else None})
    return base.lower(), title.strip(), summary, cleaned


def _branch_sha(client, config, repo, branch, authorize, token):
    data = _call(
        client,
        "GET",
        f"/api/v1/repos/{config['owner']}/{repo}/branches/{_quote_ref(branch)}",
        token,
        authorize,
    )
    sha = ((data or {}).get("commit") or {}).get("id") or ((data or {}).get("commit") or {}).get("sha") or ""
    sha = sha.lower()
    if not SHA.fullmatch(sha):
        raise RepositoryError("The draft branch could not be verified.")
    return sha


def _assert_ours(client, config, repo, branch, base, authorize, token):
    if branch in ("main", "master") or not BRANCH.fullmatch(branch):
        raise RepositoryError("Changes on the default branch are not allowed.")
    tip = _branch_sha(client, config, repo, branch, authorize, token)
    if tip == base:
        return
    commits = _call(
        client,
        "GET",
        f"/api/v1/repos/{config['owner']}/{repo}/commits?sha={quote(branch, safe='')}&limit={MAX_COMMITS}",
        token,
        authorize,
    )
    if not isinstance(commits, list) or not commits:
        raise RepositoryError("The draft branch could not be verified.")
    found = False
    for row in commits:
        sha = str((row or {}).get("sha") or "").lower()
        parents = (row or {}).get("parents") or []
        message = str(((row or {}).get("commit") or {}).get("message") or "")
        if sha == base:
            found = True
            break
        if len(parents) > 1:
            raise RepositoryError("The draft branch contains a merge.")
        if not message.startswith(AUTOMATED):
            raise RepositoryError("The draft branch contains commits that are not automated.")
    if not found:
        raise RepositoryError("The draft branch could not be verified.")


def _current_file(client, config, repo, path, ref, authorize, token):
    data = _contents(client, config, repo, path, ref, authorize, token)
    if data is None:
        return None
    if not isinstance(data, dict) or data.get("type") != "file":
        raise RepositoryError("That path is unavailable.")
    text = _decode(data.get("content", ""), data.get("encoding"))
    blob = str(data.get("sha") or "").lower()
    if not SHA.fullmatch(blob):
        raise RepositoryError("That path is unavailable.")
    return {"content": text, "sha": blob}


def _plan_files(client, config, repo, branch, files, authorize, token):
    planned = []
    for item in files:
        current = _current_file(client, config, repo, item["path"], branch, authorize, token)
        if current and current["content"] == item["content"]:
            continue
        if current:
            if item["sha"] and item["sha"] != current["sha"]:
                raise RepositoryError("The draft file revision is stale.")
            planned.append(
                {
                    "operation": "update",
                    "path": item["path"],
                    "content": base64.b64encode(item["content"].encode("utf-8")).decode("ascii"),
                    "sha": current["sha"],
                }
            )
        else:
            if item["sha"]:
                raise RepositoryError("The draft file revision is stale.")
            planned.append(
                {
                    "operation": "create",
                    "path": item["path"],
                    "content": base64.b64encode(item["content"].encode("utf-8")).decode("ascii"),
                }
            )
    return planned


def _verify_files(client, config, repo, branch, files, authorize, token):
    for item in files:
        current = _current_file(client, config, repo, item["path"], branch, authorize, token)
        if not current or current["content"] != item["content"]:
            raise RepositoryError("The draft files could not be verified.")


def _find_pull(client, config, repo, branch, authorize, token):
    pulls = _call(
        client,
        "GET",
        f"/api/v1/repos/{config['owner']}/{repo}/pulls?state=open&limit=50",
        token,
        authorize,
    )
    if not isinstance(pulls, list):
        raise RepositoryError("The draft pull request could not be verified.")
    matches = [row for row in pulls if isinstance(row, dict) and ((row.get("head") or {}).get("ref") == branch)]
    if len(matches) > 1:
        raise RepositoryError("The draft pull request could not be verified.")
    return matches[0] if matches else None


def _ensure_pull(client, config, repo, branch, default, title, summary, authorize, read, write):
    existing = _find_pull(client, config, repo, branch, authorize, read)
    if existing:
        number = existing.get("number")
        if not isinstance(number, int):
            raise RepositoryError("The draft pull request could not be verified.")
        return number
    wip = title if title.upper().startswith("WIP:") else f"WIP: {title}"
    body = (
        "Automated draft from Plane team workflow.\n"
        "\n"
        f"{_safe_text(summary, MAX_SUMMARY)}\n\n"
        "This pull request was created automatically."
    )
    _permit(authorize)
    created = _call(
        client,
        "POST",
        f"/api/v1/repos/{config['owner']}/{repo}/pulls",
        write,
        authorize,
        body={"title": wip[: MAX_TITLE + 5], "body": body, "head": branch, "base": default},
        ok=(200, 201),
    )
    number = (created or {}).get("number")
    if not isinstance(number, int):
        raise RepositoryError("The draft pull request could not be verified.")
    return number


def _verify_pull(client, config, repo, number, branch, default, revision, authorize, token):
    pull = _call(client, "GET", f"/api/v1/repos/{config['owner']}/{repo}/pulls/{number}", token, authorize)
    if not isinstance(pull, dict):
        raise RepositoryError("The draft pull request could not be verified.")
    head = pull.get("head") or {}
    base = pull.get("base") or {}
    title = str(pull.get("title") or "")
    if (
        pull.get("state") != "open"
        or pull.get("merged")
        or head.get("ref") != branch
        or str(head.get("sha") or "").lower() != revision
        or base.get("ref") != default
        or not (pull.get("draft") or title.upper().startswith("WIP:"))
    ):
        raise RepositoryError("The draft pull request could not be verified.")
