# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Compose a project-only checklist request and merge suggestions without overwriting edits."""

from django.db import transaction
from django.utils import timezone

from plane.db.models import FileAsset, Issue
from plane.team.models import Message
from plane.teamflow.models import Application, Brief, FlowStep

from .access import feature, scope, scoped_reviews, signal, unavailable
from .connectors import clean, digest
from .models import Build, Check, Record
from .service import still_current
from .validation import Checklist


def _context(review, build):
    issue = review.issue
    ids = scope(issue)
    step_ids = FlowStep.objects.filter(issue_id__in=ids).values_list("issue_id", "key")
    steps = {issue_id: key for issue_id, key in step_ids}
    briefs = Brief.objects.filter(
        issue_id__in=ids, workspace_id=issue.workspace_id, project_id=issue.project_id
    ).order_by("issue_id")[:12]
    instructions = (
        Application.objects.filter(project_id=issue.project_id, module__workflow_steps__issue_id=issue.id)
        .values_list("qa", flat=True)
        .first()
    )
    files = FileAsset.objects.filter(
        project_id=issue.project_id,
        workspace_id=issue.workspace_id,
        issue_id__in=ids,
        entity_type=FileAsset.EntityTypeContext.ISSUE_ATTACHMENT,
        is_uploaded=True,
        is_deleted=False,
        is_archived=False,
    )[:24]
    # Explicitly shared issue rooms only. No private conversations, names, file URLs or chat credentials.
    messages = Message.objects.filter(
        room__kind="issue",
        room__issue_id__in=ids,
        room__project_id=issue.project_id,
        room__workspace_id=issue.workspace_id,
        deleted=False,
    ).order_by("-created_at")[:8]
    failures = Record.objects.filter(build__review=review, action__in=["failed", "blocked"]).select_related(
        "test_case"
    )[:8]
    descriptions = Issue.issue_objects.filter(
        id__in=ids,
        project_id=issue.project_id,
        workspace_id=issue.workspace_id,
    ).order_by("sequence_id")[:12]
    return {
        "feature": clean(feature(issue)),
        "brief": [
            {
                "step": steps.get(row.issue_id, "work item"),
                "outcome": clean(row.outcome, 800),
                "requirements": clean(row.requirements, 1200),
                "acceptance": clean(row.acceptance, 1200),
                "decisions": clean(row.decisions, 800),
                "questions": clean(row.questions, 400),
            }
            for row in briefs
        ],
        "descriptions": [
            {"step": clean(row.name), "description": clean(row.description_stripped, 700)}
            for row in descriptions
            if row.description_stripped
        ],
        "qa": clean(instructions, 800),
        "decisions": [{"message_id": msg.id, "text": clean(msg.text, 500)} for msg in messages],
        "changes": [
            {"repo": item["repo"], "head": item["head"], "files": item["files"][:30], "ci": item["ci"]}
            for item in build.evidence.get("prs", [])
        ],
        "assets": [clean(asset.attributes.get("name"), 120) for asset in files],
        "failures": [
            {"step": row.test_case.spec["action"], "actual": clean(row.details.get("actual"), 500)}
            for row in failures
            if row.test_case
        ],
        "previous_checks": list(build.checks.filter(revised_at=None).values_list("spec", flat=True)[:30]),
        "build": {k: build.evidence.get(k) for k in ("server", "beh", "res", "deployed", "run")},
    }


def prepare(build):
    from plane.team.agents import agent_for, prepare_review

    review = build.review
    if build.prepared_at or build.approved_at or build.superseded_at or unavailable(review):
        return
    args = str(review.workspace_id), str(review.project_id), "qa"
    coordinator = agent_for(*args)
    if not coordinator or not still_current(review, build):
        return
    answer = prepare_review(str(review.issue_id), _context(review, build), f"qa:{build.pk}")
    if answer is None:
        return
    proposal = Checklist(data=answer)
    valid = proposal.is_valid()
    with transaction.atomic():
        review = scoped_reviews().select_for_update(of=("self",)).filter(pk=review.pk).first()
        if not review or unavailable(review):
            return
        build = Build.objects.select_for_update().get(pk=build.pk)
        if (
            build.prepared_at
            or build.approved_at
            or not still_current(review, build)
            or agent_for(*args) != coordinator
        ):
            return
        rows = proposal.validated_data if valid else {}
        if not rows.get("checks") and not build.checks.exists():
            build.questions = clean(rows.get("questions"), 1000) or "A lead should add the missing acceptance checks."
        else:
            build.questions = clean(rows.get("questions"), 1000)
        for spec in rows.get("checks", []):
            Check.objects.get_or_create(build=build, signature=digest(spec), revised_at=None, defaults={"spec": spec})
        build.change = clean(rows.get("change"), 2000)
        build.risks = clean(rows.get("risks"), 2000)
        build.prepared_at = timezone.now()
        build.save(update_fields=["change", "risks", "questions", "prepared_at", "updated_at"])
        signal(review)
        Record.objects.create(
            build=build, actor=coordinator, action="prepared", details={"checks": build.checks.count(), "valid": valid}
        )
