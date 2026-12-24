# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Advance an opted-in review using installed revisions and the project's QA coverage map."""

import base64
from fnmatch import fnmatchcase
from urllib.parse import quote

import httpx
from django.utils import timezone

from plane.db.models import IssueLink

from .connectors import Unavailable, _json, clean, origin
from .models import Check, Record
from .preview import beta_server
from .tree_diff import changed_paths


def _section(client, config, role, path, before, after, rule):
    """Narrow a shared file only when all bytes outside the bounded sections match."""

    def outside(sha):
        base = f"/api/v1/repos/{config['owner']}/{config['repositories'][role]}"
        file = _json(client, "FORGEJO", f"{base}/contents/{quote(path)}?ref={sha}")
        if file.get("type") != "file" or file.get("encoding") != "base64":
            return None
        raw = base64.b64decode("".join(file["content"].split()), validate=True)
        if len(raw) != file["size"] or len(raw) > 512_000:
            return None
        untouched = []
        cursor = 0
        for section in rule.get("ranges", [rule]):
            start, end = section["start"].encode(), section["end"].encode()
            if not start or not end or raw.count(start) != 1 or raw.count(end) != 1:
                return None
            first, last = raw.index(start), raw.index(end)
            if first < cursor or first + len(start) > last:
                return None
            untouched.append(raw[cursor : first + len(start)])
            cursor = last
        return (*untouched, raw[cursor:])

    try:
        left = outside(before)
        return left is not None and left == outside(after)
    except (Unavailable, KeyError, ValueError, TypeError, AttributeError):
        # Missing, renamed, binary or ambiguous files retain the wider dependency map.
        return False


def _paths(client, config, old, new):
    """Diff both installed trees, not just the last PR or its first page of files."""
    paths = set()
    for role in ("beh", "res"):
        for path in changed_paths(client, config, role, old[role], new[role]):
            if role == "beh" and path == "src/data" and old["pins"]["data"] != new["pins"]["data"]:
                continue  # Compare the content repository itself below.
            key = f"{role}:{path}"
            rule = config["beta_policy"].get("sections", {}).get(key)
            if rule and _section(client, config, role, path, old[role], new[role], rule):
                key = f"section:{rule['area']}:{key}"
            paths.add(key)
    before, after = old["pins"], new["pins"]
    if before.get("data") != after.get("data"):
        paths.update(f"data:{p}" for p in changed_paths(client, config, "data", before["data"], after["data"]))
    for key in before.keys() | after.keys():
        if key != "data" and before.get(key) != after.get(key):
            paths.add(f"pin:{key}")
    for key in ("game_version", "resource_source", "plan"):
        if old.get(key) != new.get(key):
            paths.add(f"build:{key}")
    return paths


def classify(paths, policy):
    """Return every affected area. Unmapped changes must never count as safe."""
    areas = set()
    unknown = []
    rules = policy["areas"]
    for path in sorted(paths):
        if any(fnmatchcase(path, pattern) for pattern in policy.get("ignore", [])):
            continue
        matches = {
            name
            for name, patterns in rules.items()
            if path.startswith(f"section:{name}:")
            or (not path.startswith("section:") and any(fnmatchcase(path, p) for p in patterns))
        }
        if not matches:
            unknown.append(clean(path, 120))
        areas.update(matches)
    return {"areas": sorted(areas), "unmapped": unknown[:5], "files": len(paths)}


def compare(config, previous, report):
    """Read outside the review transaction. Retry a failed read without replacing the last good build."""
    try:
        policy = config["beta_policy"]
        if (
            not isinstance(policy["checks"], dict)
            or not isinstance(policy["areas"], dict)
            or not policy["areas"]
            or any(
                not isinstance(v, list) or not all(isinstance(item, str) and item for item in v)
                for v in [*policy["checks"].values(), *policy["areas"].values(), policy.get("ignore", [])]
            )
        ):
            raise Unavailable("The BETA review needs a coverage map.")
        with httpx.Client(timeout=httpx.Timeout(6, connect=3), follow_redirects=False) as client:
            paths = _paths(client, config, previous, report)
            impact = classify(paths, config["beta_policy"])
            current = beta_server(_json(client, "MANAGER", "/dev-servers")["servers"])
            if any(
                current.get(key) != report[field]
                for key, field in (
                    ("updatedAt", "deployed"),
                    ("behRevision", "beh"),
                    ("resRevision", "installed_res"),
                )
            ):
                raise Unavailable("BETA changed during the comparison. Checking the next deployment.")
            return impact
    except (KeyError, TypeError, ValueError, AttributeError) as exc:
        raise Unavailable("The BETA comparison or coverage configuration is incomplete.") from exc


def advance_links(issue, refs, report):
    """Replace just the two existing review links under the same lock as the build switch."""
    changes = []
    for pr in report["prs"]:
        role = pr["role"]
        number = dict(refs)[role]
        if role not in ("beh", "res") or pr["number"] == number:
            continue
        prefix = f"{origin('FORGEJO')}/"
        if not pr["url"].startswith(prefix):
            raise Unavailable("Unexpected BETA source repository.")
        before = pr["url"].rsplit("/", 1)[0] + f"/{number}"
        matches = list(
            IssueLink.objects.select_for_update().filter(
                issue=issue,
                project_id=issue.project_id,
                workspace_id=issue.workspace_id,
                url__in=[before, before + "/"],
            )
        )
        if len(matches) != 1:
            raise Unavailable("Keep one link to each BETA repository on this review.")
        link = matches[0]
        link.metadata = {**link.metadata, "prior_beta_pr": link.url}
        link.url = pr["url"]
        link.title = f"{role.upper()} #{pr['number']} · Installed BETA build"
        changes.append(link)
    for link in changes:
        link.save(update_fields=["metadata", "url", "title", "updated_at"])


def inherit(build, source, impact, policy):
    """Keep one row per active specification and record why any fresh retest is necessary."""
    affected = set(impact["areas"])
    coverage = policy["checks"]
    unmapped = []
    retests = []
    records = []
    checks = []
    for old in source.checks.filter(revised_at=None):
        topics = coverage.get(old.signature, [])
        known = bool(topics) and all(topic in policy["areas"] for topic in topics)
        hits = sorted(affected.intersection(topics)) if known else []
        uncertain = bool(impact["unmapped"]) or (not known and bool(affected))
        status = old.status
        requested = old.requested_tester_id
        if status == Check.Status.PASSED and uncertain and not hits:
            unmapped.append(old.signature)
        if hits and status in (Check.Status.PASSED, Check.Status.FAILED, Check.Status.BLOCKED, Check.Status.EXCEPTION):
            status = Check.Status.RETEST
            requested = old.tester_id or requested
            retests.append(old.signature)
        elif status in (Check.Status.PASSED, Check.Status.EXCEPTION):
            # Only verified, unaffected passes can be restored by _retain_passes.
            status = Check.Status.UNTESTED
            requested = None
        elif status == Check.Status.CLAIMED:
            # Do not submit against a different deployment or renew a stale lease.
            status = Check.Status.RETEST if requested else Check.Status.UNTESTED
            requested = old.tester_id or requested
        check = Check(
            build=build,
            previous=old,
            spec=old.spec,
            signature=old.signature,
            status=status,
            requested_tester_id=requested,
            bug_id=old.bug_id,
        )
        checks.append(check)
        if old.signature in retests:
            records.append(
                Record(
                    build=build,
                    test_case=check,
                    action="retest",
                    details={"actual": "BETA changed " + ", ".join(hits) + ".", "source_build": str(source.pk)},
                )
            )
    Check.objects.bulk_create(checks)
    Record.objects.bulk_create(records)
    impact.update(retests=retests, unverified=unmapped, source=str(source.pk))
    build.evidence["beta_impact"] = impact
    build.prepared_at = timezone.now()
    build.questions = source.questions
    build.change = "BETA updated " + ", ".join(sorted(affected)) + "." if affected else "BETA deployment refreshed."
    build.risks = f"{len(retests)} targeted retests. Previous results retain their original tester and date."
    if unmapped or impact["unmapped"]:
        paths = ", ".join(impact["unmapped"]) or "checks without a coverage mapping"
        question = f"Which checks could be affected by {paths}? Review earlier evidence before requesting more tests."
        if question not in build.questions:
            build.questions = (build.questions + "\n" + question).strip()[:1000]
    build.save(update_fields=["prepared_at", "change", "risks", "questions", "evidence", "updated_at"])
    return set(unmapped)
