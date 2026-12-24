# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

from collections import Counter

from django.db.models import Count, Q
from rest_framework.exceptions import NotFound

from plane.db.models import Issue

from .access import feature, list_access, permissions, review_step, scope, scoped_reviews, unavailable
from .connectors import digest, project_settings
from .devices import covers_device
from .lead_request import ASKED
from .models import Build, Check, Record, Release
from .notices import staff_copy
from .release import release_data


def list_data(reviews, user):
    active = (
        Build.objects.filter(
            review_id__in=reviews.values("pk"),
            superseded_at=None,
            approved_at=None,
        )
        .annotate(
            pending=Count(
                "checks",
                filter=Q(checks__revised_at=None)
                & ~Q(checks__status__in=[Check.Status.PASSED, Check.Status.EXCEPTION]),
            ),
            mine=Count(
                "checks",
                filter=Q(checks__revised_at=None, checks__status=Check.Status.CLAIMED, checks__tester=user),
            ),
            open_checks=Count(
                "checks",
                filter=Q(questions="", checks__revised_at=None)
                & Q(checks__status__in=[Check.Status.UNTESTED, Check.Status.RETEST]),
            ),
        )
        .values("review_id", "pending", "mine", "open_checks", "questions")
    )
    counts = {row["review_id"]: row for row in active}
    candidates = [
        review
        for review in reviews
        if counts.get(review.pk) and project_settings(review.project_id)
    ]
    access = list_access(candidates, user)
    rows = []
    for review in candidates:
        allowed, name, reason = access[review.pk]
        if not allowed.test:
            continue
        row = counts[review.pk]
        held = bool(row["questions"])
        # Testers keep the previous queue: hide a hold unless they already own a check.
        if held and not allowed.manage and not row["mine"]:
            continue
        available = not reason
        rows.append(
            {
                "id": review.pk,
                "identifier": f"{review.project.identifier}-{review.issue.sequence_id}",
                "project_id": review.project_id,
                "name": name,
                "available": available,
                "paused": review.paused,
                "pending": row["pending"],
                "mine": row["mine"],
                "open_checks": row["open_checks"],
                # Boolean only. Question text stays on the Review, and only a lead can answer.
                "needs_answer": bool(allowed.manage and held and available),
            }
        )
    return rows


def _name(user):
    if user:
        return user.display_name or user.first_name or "Teammate"
    return None


def _asset(review, asset):
    if (
        not asset
        or asset.deleted_at
        or asset.is_deleted
        or asset.is_archived
        or not asset.is_uploaded
        or asset.issue_id != review.issue_id
        or asset.workspace_id != review.workspace_id
        or asset.project_id != review.project_id
    ):
        return None
    return {"id": asset.pk, "name": asset.attributes.get("name", "Evidence"), "url": asset.asset_url}


def _records(review, records):
    return [
        {
            "id": row.pk,
            "action": row.action,
            "actor": _name(row.actor),
            "at": row.at,
            "details": {
                key: value
                for key, value in row.details.items()
                if key not in (
                    "owners", "target_id", "bug_id", "detail", "notes", "release_id", "request_id", "question_digest",
                )
            },
            "file": _asset(review, row.asset),
        }
        for row in records
    ]


def _check(review, check, records, *, active):
    bug = check.bug
    if bug and (
        bug.project_id != review.project_id
        or bug.workspace_id != review.workspace_id
        or bug.deleted_at
        or bug.is_draft
        or bug.archived_at
    ):
        bug = None
    history = _records(review, records)
    status = check.status
    if active or status == Check.Status.UNTESTED:
        # Preserve original timestamps, tester and evidence for older free-form
        # passes. Reflect the corrected coverage even before the next sync.
        for entry in history:
            if entry["action"] in ("passed", "carried") and not covers_device(check.spec["platform"], entry["details"]):
                entry["action"] = "partial"
        if status in (Check.Status.PASSED, Check.Status.UNTESTED):
            decisions = {"passed", "carried", "partial", "retest", "blocked", "exception", "failed"}
            latest = next((row["action"] for row in history if row["action"] in decisions), None)
            if latest == "partial":
                status = "partial"
    return {
        **check.spec,
        "id": check.pk,
        "status": status,
        "tester_id": check.tester_id if status != "partial" else None,
        "tester": _name(check.tester) if status != "partial" else None,
        "requested_tester": _name(check.requested_tester),
        "records": history,
        "bug": {"id": bug.id, "name": f"{review.project.identifier}-{bug.sequence_id}"} if bug else None,
    }


def _build_data(review, build, can_release, reason):
    reason = "A newer preview replaced this build." if build.superseded_at else reason
    groups = {}
    previous_runs = []
    question_digest = digest(build.questions) if build.questions and not build.superseded_at else None
    lead_asked_at = None
    for record in build.records.select_related("asset__workspace", "actor"):
        if question_digest and record.action == ASKED and record.details.get("question_digest") == question_digest:
            lead_asked_at = record.at
        if record.action == "bot run":
            previous_runs.append(record.details["run"])
            continue
        groups.setdefault(record.test_case_id, []).append(record)
    rows = list(build.checks.select_related("tester", "requested_tester", "bug"))
    pending = [
        row for row in rows if not row.revised_at and row.status not in (Check.Status.PASSED, Check.Status.EXCEPTION)
    ]
    current, retired = [], []
    for row in rows:
        collection = retired if row.revised_at else current
        active = not (row.revised_at or build.approved_at or build.superseded_at)
        collection.append(_check(review, row, groups.get(row.pk, []), active=active))
    # A change of code or plan requires a lead decision. Surface previous evidence
    # on the exact same instructions so a lead can waive an unaffected check.
    if not build.superseded_at and not build.approved_at and pending:
        waiting = {row.signature: row for row in pending if row.status == Check.Status.UNTESTED and row.previous_id}
        earlier = {}
        if waiting:
            history = Record.objects.filter(
                build__review=review, build__superseded_at__isnull=False,
                test_case__signature__in=waiting,
                action__in=["passed", "failed", "retest", "blocked", "partial", "exception", "late report"],
            ).select_related("test_case", "actor", "asset__workspace").order_by(
                "test_case__signature", "-at", "-id"
            ).distinct("test_case__signature")
            for record in history:
                earlier.setdefault(record.test_case.signature, record)
        prior = {
            waiting[key].pk: _records(review, [record])[0] for key, record in earlier.items()
            if record.action == "passed" and record.test_case.status == Check.Status.PASSED
            and record.actor_id and record.test_case.spec == waiting[key].spec
            and covers_device(waiting[key].spec["platform"], record.details)
        }
        for row in current:
            if row["id"] in prior and row["status"] == "untested" and not any(
                r["action"] in {"partial", "failed", "blocked", "retest"} for r in row["records"]
            ):
                row["previous_pass"] = prior[row["id"]]
    return {
        **build.evidence,
        "id": build.pk,
        "verified_at": build.verified_at,
        "superseded_at": build.superseded_at,
        "available": not reason,
        "reason": reason,
        "prepared_at": build.prepared_at,
        "change": build.change,
        "risks": build.risks,
        "questions": build.questions,
        "lead_asked_at": lead_asked_at,
        "staff": staff_copy(review, build, pending) if pending and not reason and not build.questions else "",
        "checks": current,
        "previous_runs": previous_runs,
        "retired": retired,
        "records": _records(review, groups.get(None, [])),
        "approved_at": build.approved_at,
        "approved_by": _name(build.approved_by),
        "screenshot": _asset(review, build.screenshot),
        "release": release_data(build.release, can_release),
    }


def review_data(issue, user, requested=None):
    review = scoped_reviews().filter(pk=issue.pk, project_id=issue.project_id).first()
    adopted = bool(review or review_step(issue))
    if not adopted and issue.name.strip().casefold() != "review":
        # Coding and Assets show a link to the same evidence, never a second editable copy.
        related = scoped_reviews().filter(issue_id__in=scope(issue), project_id=issue.project_id)
        return {
            "enabled": False,
            "related": [
                {
                    "id": item.pk,
                    "identifier": f"{item.project.identifier}-{item.issue.sequence_id}",
                    "name": feature(item.issue),
                    "prs": item.observation.get("prs", []),
                    "reason": unavailable(item),
                    "join": item.observation.get("join", ""),
                }
                for item in related
            ],
        }
    allowed = permissions(issue, user)
    result = {
        "enabled": True,
        "me": user.pk,
        "issue_id": issue.pk,
        "name": feature(issue),
        "can_test": allowed.test,
        "can_manage": allowed.manage,
        "can_release": allowed.release,
        "tracking": adopted,
        "paused": bool(review and review.paused),
        "checked_at": review.checked_at if review else None,
        "reason": unavailable(review) if review else "Waiting for the first preview check.",
        "prs": review.observation.get("prs", []) if review else [],
        "build": None,
        "history": [],
        "drafts": [],
        "targets": [],
        "summary": {},
    }
    if not review:
        return result
    builds = list(review.builds.select_related("approved_by", "release", "screenshot__workspace"))
    result["history"] = [
        {
            "id": item.pk,
            "verified_at": item.verified_at,
            "server": item.evidence["server"],
            "beh": item.evidence["beh"],
            "res": item.evidence["res"],
            "approved_at": item.approved_at,
        }
        for item in builds
    ]
    if requested:
        current = next((item for item in builds if item.pk == requested), None)
        if not current:
            raise NotFound("Build not found.")
    else:
        current = next((item for item in builds if item.superseded_at is None), None)
    if current:
        result["build"] = _build_data(review, current, allowed.release, result["reason"])
        checks = result["build"]["checks"]
        result["summary"] = dict(Counter(row["status"] for row in checks))
        # Leads retain their controls for answering, editing and rechecking the preview.
        if current.questions and not allowed.manage and not current.superseded_at and not current.approved_at:
            result["can_test"] = allowed.test and any(
                row["status"] == Check.Status.CLAIMED and row["tester_id"] == user.pk for row in checks
            )
    if allowed.manage:
        targets = Issue.issue_objects.filter(
            id__in=scope(issue), project=issue.project, workspace_id=issue.workspace_id
        ).exclude(pk=issue.pk)
        result["targets"] = [
            {"id": item.pk, "name": f"{issue.project.identifier}-{item.sequence_id} · {item.name}"} for item in targets
        ]
    if allowed.release:
        result["drafts"] = list(
            Release.objects.filter(project=issue.project)
            .order_by("-updated_at")
            .values("version", "updated_at", "baseline", "target", "blog_url", "notes")[:30]
        )
        replaced = {}
        for item in builds:
            if item.superseded_at and item.release_id and item.release.project_id == issue.project_id:
                replaced[item.release.version] = item.pk
        for draft in result["drafts"]:
            draft["replace_id"] = replaced.get(draft["version"])
    return result
