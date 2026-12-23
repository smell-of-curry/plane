# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

from django.db import transaction
from django.utils import timezone
from rest_framework.exceptions import PermissionDenied, ValidationError

from plane.db.models import Issue, IssueAssignee
from plane.team.access import uid
from plane.teamflow.models import FlowStep

from .access import Conflict, permissions, scope, scoped_reviews, signal, unavailable
from .connectors import clean, digest
from .models import Build, Check, Record
from .outcomes import test_action
from .release import MILESTONES, record_milestone, save_draft
from .service import enroll, refresh, still_current
from .validation import Specification, TestResult, evidence, validated

TEST_ACTIONS = {"claim", "release", "passed", "failed", "blocked", "exception", "retest", "context"}
LIVE_ACTIONS = {"claim", "passed", "failed", "approve"}
MANAGE_ACTIONS = {"track", "pause", "resume", "add", "revise", "approve", "clarify", "exception", "retest"}


def _access(issue, actor, action):
    allowed = permissions(issue, actor)
    if not allowed.test or (action in MANAGE_ACTIONS and not allowed.manage):
        raise PermissionDenied("This action requires a QA tester or project lead.")
    if action in MILESTONES | {"draft"} and not allowed.release:
        raise PermissionDenied("A project lead must record release decisions.")
    return allowed


def _edit(build, actor, data, action):
    spec = validated(Specification, data.get("spec"))
    signature = digest(spec)
    if build.checks.filter(signature=signature, revised_at=None).exists():
        raise Conflict("This check already exists.")
    old = None
    if action == "revise":
        old = build.checks.select_for_update().filter(pk=data.get("check_id"), revised_at=None).first()
        if not old:
            raise Conflict()
        if old.status in (Check.Status.CLAIMED, Check.Status.FAILED):
            raise Conflict("Release an open claim or verify a corrected build before replacing this check.")
        old.revised_at = timezone.now()
        old.save(update_fields=["revised_at"])
    if build.checks.filter(revised_at=None).count() >= 100:
        raise ValidationError("Use a separate review for additional coverage.")
    check = Check.objects.create(
        build=build,
        spec=spec,
        signature=signature,
        previous=old,
        status=Check.Status.RETEST if old else Check.Status.UNTESTED,
        requested_tester_id=old.tester_id if old else None,
    )
    # A lead taking over preparation fences a late agent proposal.
    if not build.prepared_at:
        build.prepared_at = timezone.now()
        build.save(update_fields=["prepared_at"])
    Record.objects.create(actor=actor, build=build, action=action, test_case=check, details={"spec": spec})


def _approve(review, build, actor):
    checks = build.checks.filter(revised_at=None)
    if any(pr["role"] == "res" and pr["ci"] != "success" for pr in build.evidence["prs"]):
        raise Conflict("The linked RES revision needs passing CI before QA sign-off.")
    if build.questions:
        raise Conflict("Resolve the open checklist questions first.")
    if not checks.exists() or checks.exclude(status__in=[Check.Status.PASSED, Check.Status.EXCEPTION]).exists():
        raise Conflict("All checks need a pass or an explicit exception.")
    engineering = FlowStep.objects.filter(
        issue_id__in=scope(review.issue), key__in=["coding", "res-integration"]
    ).values("issue_id")
    if IssueAssignee.objects.filter(issue_id__in=engineering, assignee=actor).exists():
        raise PermissionDenied("A different lead must approve QA for your implementation.")
    build.approved_at = timezone.now()
    build.approved_by = actor
    build.save(update_fields=["approved_at", "approved_by", "updated_at"])
    Record.objects.create(
        actor=actor,
        build=build,
        action="QA approved",
        details={"checks": checks.count(), "exceptions": checks.filter(status=Check.Status.EXCEPTION).count()},
    )


def _late_report(review, build, actor, data):
    """Evidence arriving after a swap cannot affect current issue state or coverage."""
    values = validated(TestResult, data)
    check = build.checks.filter(pk=data.get("check_id")).first()
    if not check:
        raise Conflict("This check is unavailable.")
    asset = evidence(review.issue, values.get("evidence_id"))
    if not values.get("actual"):
        raise ValidationError("Describe the observed behavior on the previous build.")
    details = {k: clean(values[k], 3000) for k in ("device", "device_model", "client_version", "actual", "context")}
    Record.objects.create(build=build, test_case=check, actor=actor, asset=asset, action="late report", details=details)


def _enqueue(issue_id):
    from .tasks import synchronize_review

    transaction.on_commit(lambda: synchronize_review.delay(str(issue_id)), robust=True)


def perform(issue, actor, data):
    action = data.get("action")
    if not isinstance(action, str) or action not in (
        TEST_ACTIONS | MANAGE_ACTIONS | MILESTONES | {"draft", "sync", "late report"}
    ):
        raise ValidationError("Unknown review action.")
    _access(issue, actor, action)
    if action in TEST_ACTIONS | {"revise", "late report"}:
        uid(data.get("check_id"))
    if action not in {"track", "sync", "pause", "resume"}:
        uid(data.get("build_id"))
    if action == "track":
        if issue.name.strip().casefold() != "review":
            raise ValidationError("Start QA on a Review work item.")
        with transaction.atomic():
            enroll(issue, explicit=True)
            _enqueue(issue.pk)
        return
    if action in LIVE_ACTIONS | {"sync"}:
        review = scoped_reviews().filter(pk=issue.id).first()
        if not review and action == "sync":
            review = enroll(issue)
        if not review:
            raise Conflict("A lead needs to enable QA on this Review first.")
        if (
            action == "sync"
            and review.checked_at
            and timezone.now() - review.checked_at < timezone.timedelta(seconds=10)
        ):
            return
        # Never hold row locks during upstream HTTP calls.
        if (
            action != "sync"
            and not review.builds.filter(pk=data.get("build_id"), superseded_at=None, approved_at=None).exists()
        ):
            raise Conflict()
        build = refresh(issue.id, quick=action in ("claim", "passed", "failed"))
        if action == "sync":
            if build:
                _enqueue(issue.id)
            return
        if not build or str(build.id) != str(data.get("build_id")):
            raise Conflict("The preview changed or is unavailable. Refresh before submitting a result.")
    with transaction.atomic():
        issue = Issue.issue_objects.select_for_update(of=("self",)).get(
            id=issue.id, workspace_id=issue.workspace_id, project_id=issue.project_id
        )
        review = scoped_reviews().select_for_update(of=("self",)).filter(pk=issue.id).first()
        if not review:
            raise Conflict("The review is unavailable.")
        allowed = _access(issue, actor, action)
        signal(review)
        if action in ("pause", "resume"):
            review.paused = action == "pause"
            review.reason = "QA paused." if review.paused else "Checking the preview again."
            review.save(update_fields=["paused", "reason"])
            current = review.builds.filter(superseded_at=None).first()
            if current:
                Record.objects.create(actor=actor, build=current, action=action)
            if not review.paused:
                _enqueue(issue.id)
            return
        build = Build.objects.select_for_update().filter(review=review, id=data.get("build_id")).first()
        if not build:
            raise Conflict()
        if action == "late report":
            _late_report(review, build, actor, data)
            return
        if action == "draft":
            if build.superseded_at:
                raise Conflict("Start the release from the latest verified review.")
            save_draft(review, build, actor, data)
            return
        if action in MILESTONES:
            record_milestone(review, build, actor, action, data)
            return
        if build.superseded_at or build.approved_at:
            raise Conflict("This build is closed.")
        if action != "release" and (unavailable(review) or not still_current(review, build)):
            raise Conflict("The review is paused, unavailable or has changed.")
        if action in TEST_ACTIONS:
            action = test_action(review, build, actor, allowed, action, data)
        elif action in ("add", "revise"):
            _edit(build, actor, data, action)
        elif action == "clarify":
            answer = clean(data.get("answer"), 2000)
            if not answer or not build.questions:
                raise ValidationError("Answer the open question.")
            from .lead_request import close_request

            close_request(build, answer)
            Record.objects.create(
                actor=actor, build=build, action=action, details={"questions": build.questions, "answer": answer}
            )
            build.questions = ""
            build.save(update_fields=["questions", "updated_at"])
        elif action == "approve":
            _approve(review, build, actor)
        if action in {"failed", "blocked", "partial", "add", "clarify", "retest"}:
            _enqueue(issue.id)
