# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Read only allowlisted PR metadata, installed revisions and sanitized test receipts."""

import base64
import hashlib
import json
import os
import re
from datetime import datetime
from tempfile import SpooledTemporaryFile
from urllib.parse import urlsplit

import httpx


SHA = re.compile(r"[0-9a-f]{40}")
SLUG = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}")
RES_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,63}")
RUN = re.compile(r"run-pr-[1-9][0-9]*-[0-9]+")
BETA_RUN = re.compile(r"run-beta-[0-9]+")
MAX_BODY = 16 * 1024 * 1024
MAX_ARTIFACT = 256 * 1024 * 1024


class Unavailable(Exception):
    """A user-safe reason. Upstream bodies, headers and exceptions never go into evidence."""


def project_settings(project_id):
    try:
        settings = json.loads(os.getenv("TEAM_QA_PROJECTS", "{}"))
        project = settings.get(str(project_id), {})
        repos = project.get("repositories", {})
        if (
            SLUG.fullmatch(project.get("owner", ""))
            and repos
            and len(set(repos.values())) == len(repos)
            and all(SLUG.fullmatch(key) and SLUG.fullmatch(value) for key, value in repos.items())
        ):
            return project
    except (ValueError, AttributeError, TypeError):
        pass
    return {}


def beta_review(config, issue_id):
    """Only operator settings can opt a specific Review into shared BETA testing."""
    reviews = config.get("beta_reviews", {})
    if not isinstance(reviews, dict):
        raise Unavailable("BETA review configuration is incomplete.")
    if str(issue_id) not in reviews:
        return None
    entry = reviews[str(issue_id)]
    if not isinstance(entry, dict) or not all(
        isinstance(entry.get(role), str) and SHA.fullmatch(entry[role]) for role in ("beh", "res")
    ):
        raise Unavailable("BETA review requires exact BEH and RES merge revisions.")
    return entry


def beta_anchor(config, entry):
    """Bind a verified moving deployment to the operator-selected project and starting pair."""
    return digest([config["owner"], config["repositories"], entry["beh"], entry["res"]])


def beta_matches(config, issue_id, evidence):
    entry = beta_review(config, issue_id)
    if entry is None:
        return evidence.get("server") != "BETA"
    if evidence.get("server") != "BETA":
        return False
    if all(evidence.get(role) == entry[role] for role in ("beh", "res")):
        return True
    if entry.get("follow_main") is not True or evidence.get("beta_anchor") != beta_anchor(config, entry):
        return False
    return all(
        SHA.fullmatch(evidence.get(role) or "")
        and any(
            pr.get("role") == role and pr.get("repo") == config["repositories"].get(role)
            and pr.get("state") == "merged" and pr.get("base_branch") == "main"
            and pr.get("merge_sha") == evidence[role]
            for pr in evidence.get("prs", [])
        )
        for role in ("beh", "res")
    )


def origin(service):
    url = os.getenv(f"TEAM_QA_{service}_URL", "").rstrip("/")
    parts = urlsplit(url)
    internal = (
        service == "MANAGER" and parts.scheme == "http" and parts.netloc == os.getenv("TEAM_QA_INTERNAL_MANAGER_HOST")
    )
    if (
        (parts.scheme != "https" and not internal)
        or not parts.hostname
        or parts.username is not None
        or (parts.path and not (service == "MANAGER" and parts.path == "/plane-preview"))
        or parts.query
        or parts.fragment
    ):
        raise Unavailable(f"The {service.lower()} connection needs an HTTPS origin.")
    return url


def digest(obj):
    return hashlib.sha256(json.dumps(obj, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def clean(value, limit=240):
    if not isinstance(value, str):
        return ""
    text = re.sub(r"(?:https?://|[?&](?:t|token|access_token|key)=)\S+", "[link omitted]", value[:limit], flags=re.I)
    return re.sub(
        r"(?:(?:authorization|secret|password|token|api[_-]?key)\s*[:=]\s*(?:Bearer\s+)?|Bearer\s+)\S+",
        "[credential omitted]",
        text,
        flags=re.I,
    ).strip()


def links_for(config, links):
    """Users can supply only PR numbers on the explicitly configured repositories."""
    forge = origin("FORGEJO")
    result = set()
    for role, repo in config["repositories"].items():
        prefix = f"{forge}/{config['owner']}/{repo}/pulls/"
        for link in links:
            if match := re.fullmatch(re.escape(prefix) + r"([1-9]\d{0,8})/?", link):
                result.add((role, int(match.group(1))))
    return sorted(result)


def _json(client, service, path):
    token = os.getenv(f"TEAM_QA_{service}_TOKEN", "")
    if not token:
        raise Unavailable(f"The {service.lower()} connection needs an access token.")
    auth = f"token {token}" if service == "FORGEJO" else token
    try:
        with client.stream("GET", f"{origin(service)}{path}", headers={"Authorization": auth}) as response:
            if response.status_code != 200:
                raise Unavailable(f"Could not verify {service.lower()} (HTTP {response.status_code}).")
            data = bytearray()
            for chunk in response.iter_bytes():
                data.extend(chunk)
                if len(data) > MAX_BODY:
                    raise Unavailable(f"The {service.lower()} response exceeded the size limit.")
            return json.loads(data)
    except (httpx.HTTPError, ValueError) as exc:
        raise Unavailable(f"Could not verify {service.lower()}. Try again shortly.") from exc


def load_artifact(run_id, index, kind):
    """The stored evidence fixes the run and index. No browser ever receives a manager URL."""
    if not RUN.fullmatch(run_id) or kind not in ("screenshot", "video") or not 0 <= index < 10000:
        raise Unavailable("Unknown test artifact.")
    token = os.getenv("TEAM_QA_MANAGER_TOKEN")
    if not token:
        raise Unavailable("The preview connection is unavailable.")
    path = f"{origin('MANAGER')}/dev-servers/tests/{run_id}/artifacts/{index}"
    # The full viewer recording can be hundreds of MiB. Keep only small screenshots
    # in memory and close the private temporary file at the end of the response.
    body = SpooledTemporaryFile(max_size=2 * 1024 * 1024)
    try:
        with httpx.stream("GET", path, headers={"Authorization": token}, timeout=12, follow_redirects=False) as reply:
            if reply.status_code != 200:
                raise Unavailable("The preview no longer retains that artifact.")
            size = int(reply.headers.get("Content-Length", "0"))
            if not 0 < size <= MAX_ARTIFACT:
                raise Unavailable("The artifact length is unavailable or exceeds the size limit.")
            for chunk in reply.iter_bytes(chunk_size=64 * 1024):
                if body.tell() + len(chunk) > size:
                    raise Unavailable("The artifact exceeds the download limit.")
                body.write(chunk)
            if body.tell() != size:
                raise Unavailable("The artifact transfer ended early.")
        body.seek(0)
        header = body.read(8)
        body.seek(0)
        if kind == "screenshot" and header == b"\x89PNG\r\n\x1a\n":
            return body, "image/png"
        if kind == "video" and header.startswith(b"\x1a\x45\xdf\xa3"):
            return body, "video/webm"
        raise Unavailable("The artifact format is unavailable.")
    except Unavailable:
        body.close()
        raise
    except (httpx.HTTPError, OSError, ValueError) as exc:
        body.close()
        raise Unavailable("Could not fetch the artifact.") from exc


def _review_status(reviews, head):
    latest = {}
    for item in reviews:
        if item.get("dismissed") or item.get("stale") or item.get("commit_id") != head:
            continue
        state = item.get("state")
        if state in ("APPROVED", "REQUEST_CHANGES", "CHANGES_REQUESTED"):
            latest[(item.get("user") or {}).get("id")] = state
    if any(value != "APPROVED" for value in latest.values()):
        return "changes requested"
    return "approved" if latest else "awaiting review"


def _record_pr(client, config, role, number, previous, quick=False):
    repo = config["repositories"][role]
    base = f"/api/v1/repos/{config['owner']}/{repo}"
    pull = f"{base}/pulls/{number}"
    data = _json(client, "FORGEJO", pull)
    head = data["head"]["sha"]
    branch = data["head"]["ref"]
    if not SHA.fullmatch(head) or not branch or len(branch) > 250 or data["number"] != number:
        raise Unavailable("Forgejo did not return a complete revision for this pull request.")
    source = data["head"].get("repo_id") or (data["head"].get("repo") or {}).get("id")
    target = data["base"].get("repo_id") or (data["base"].get("repo") or {}).get("id")
    if not source or source != target:
        raise Unavailable("Fork pull requests require a separate trusted preview.")
    record = {
        "role": role,
        "repo": repo,
        "number": number,
        "branch": clean(branch, 250),
        "base_branch": clean(data["base"].get("ref"), 250),
        "head": head,
        "author": clean(data["user"].get("login"), 100),
        "url": f"{origin('FORGEJO')}/{config['owner']}/{repo}/pulls/{number}",
        "state": "merged" if data.get("merged") else clean(data.get("state"), 16),
        "merge_sha": data.get("merge_commit_sha") if data.get("merged") else None,
        "preview": any(label.get("name") == "dev-server" for label in data.get("labels") or []),
        "ci": "unknown",
        "review": "unknown",
        "checks": [],
        "files": [],
        "changed": data.get("changed_files", 0),
    }
    if previous and previous["head"] == head and previous["url"] == record["url"] and quick:
        for key in ("ci", "checks", "files", "review", "incomplete"):
            if key in previous:
                record[key] = previous[key]
        return record
    # Optional metadata is never permission to merge. Failure to read it is explicit.
    try:
        status = _json(client, "FORGEJO", f"{base}/commits/{head}/status")
        if status.get("sha") == head:
            record["ci"] = clean(status.get("state"), 20)
            record["checks"] = [
                {"name": clean(row.get("context"), 120), "status": clean(row.get("status"), 20)}
                for row in (status.get("statuses") or [])[:80]
            ]
        reviews = _json(client, "FORGEJO", f"{pull}/reviews?limit=50")
        if len(reviews) < 50:
            record["review"] = _review_status(reviews, head)
        if previous and previous["head"] == head and previous["files"]:
            record["files"] = previous["files"]
        else:
            files = _json(client, "FORGEJO", f"{pull}/files?limit=50")
            record["files"] = [clean(row.get("filename"), 250) for row in files[:50]]
    except Unavailable:
        record["incomplete"] = True
    return record


def _pins(client, config, head):
    base = f"/api/v1/repos/{config['owner']}/{config['repositories']['beh']}/contents"
    pins = {}
    try:
        data = _json(client, "FORGEJO", f"{base}/src/data?ref={head}")
        if data.get("type") == "submodule" and SHA.fullmatch(data.get("sha", "")):
            pins["data"] = data["sha"]
    except Unavailable:
        pass
    try:
        lock = _json(client, "FORGEJO", f"{base}/package-lock.json?ref={head}")
        packages = json.loads(base64.b64decode(lock["content"]))["packages"]
        for role, package in [("sdk", "go-test-bds"), ("showdown", config["repositories"].get("showdown"))]:
            if not package:
                continue
            package_data = packages.get(f"node_modules/{package}", {})
            ref = package_data.get("resolved", "")
            if match := re.search(r"#([a-f0-9]{40})$", ref):
                pins[role] = match[1]
            elif ref.startswith("file:") and role == "showdown":
                pins[role] = clean(ref, 160)
                pins["archive_integrity"] = clean(package_data.get("integrity"), 160)
    except (Unavailable, ValueError, KeyError, TypeError):
        pass
    return pins


def _run_receipt(runs, server):
    # Legacy managers offer no per-run pack hashes. The deployment time and key are
    # necessary to show a run as a time-correlated observation, never as a retail pass.
    try:
        deployed = datetime.fromisoformat(server["updatedAt"]).timestamp() * 1000
    except (ValueError, KeyError, TypeError):
        return {}
    beta = server.get("type") == "beta" and server.get("name") == "BETA"
    key = "beta" if beta else f"pr-{server['prNumber']}"
    run_pattern = BETA_RUN if beta else RUN
    for run in sorted(runs, key=lambda row: row.get("startedAtMs", 0), reverse=True):
        run_id = run.get("runId", "")
        if not run_pattern.fullmatch(run_id) or not run_id.startswith(f"run-{key}-") or run.get("key") != key:
            continue
        if run.get("startedAtMs", 0) < deployed:
            continue
        if run.get("behRevision", server["behRevision"]) != server["behRevision"]:
            continue
        if run.get("resRevision", server["resRevision"]) != server["resRevision"]:
            continue
        totals = run.get("totals") or {}
        return {
            "id": run_id,
            "status": clean(run.get("status"), 20),
            "started": run["startedAtMs"],
            "sha": clean(run.get("botSha"), 40),
            "pin": clean(run.get("botShaSource"), 20),
            "counts": {field: int(totals.get(field, 0)) for field in ("passed", "failed", "skipped")},
            "coverage": "pack revisions" if run.get("behRevision") and run.get("resRevision") else "time only",
            "gaps": [
                {"name": clean(test.get("name")), "status": clean(test.get("status"), 20)}
                for test in run.get("tests") or []
                if test.get("status") in ("failed", "skipped")
            ][:40],
            "artifacts": []
            if beta
            else [
                {"index": i, "kind": item["kind"]}
                for i, item in enumerate(run.get("artifacts") or [])
                if item.get("kind") in ("screenshot", "video") and 0 < item.get("bytes", 0) <= MAX_ARTIFACT
            ][:80],
        }
    return {}
