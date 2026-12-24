# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

from django.db import transaction
from django.utils import timezone

from plane.db.models import Issue, IssueLink
from plane.teamflow.models import Brief, FlowStep

from . import beta as tracking
from .access import Conflict, pause_reason, review_step, scope, scoped_reviews, signal
from .connectors import Unavailable, beta_matches, beta_review, digest, links_for, project_settings
from .devices import covers_device, reopen_mismatches
from .models import Build, Check, Record, Review
from .preview import identity, observe


def _references(issue):
    config = project_settings(issue.project_id)
    # A shared release module also contains historical source PRs. Only the
    # links on its explicitly configured release card identify the deployed pair.
    ids = [issue.pk] if beta_review(config, issue.pk) is not None else scope(issue)
    links = IssueLink.objects.filter(
        issue_id__in=ids, project_id=issue.project_id, workspace_id=issue.workspace_id
    ).values_list("url", flat=True)
    return links_for(config, list(links))


def _plan(issue):
    ids = scope(issue)
    briefs = (
        Brief.objects.filter(issue_id__in=ids, project_id=issue.project_id, workspace_id=issue.workspace_id)
        .order_by("issue_id")
        .values_list("issue_id", "version")
    )
    steps = FlowStep.objects.filter(issue_id__in=ids, key__in=["planning", "investigation"]).values("issue_id")
    descriptions = (
        Issue.issue_objects.filter(id__in=steps).order_by("id").values_list("description_stripped", flat=True)
    )
    return digest([[(str(pk), version) for pk, version in briefs], list(descriptions), issue.description_stripped])


def review_context(issue_id):
    """The reviewer only receives safe metadata for PRs still linked to the shared issue."""
    review = scoped_reviews().filter(pk=issue_id).first()
    if not review or pause_reason(review):
        return []
    if not review.checked_at or timezone.now() - review.checked_at > timezone.timedelta(minutes=5):
        return []
    try:
        refs = _references(review.issue)
    except Unavailable:
        return []
    prs = review.observation.get("prs", [])
    if refs != [(item["role"], item["number"]) for item in prs]:
        return []
    fields = ("repo", "url", "head", "branch", "ci", "review", "author")
    return [{field: item[field] for field in fields} for item in prs if item["state"] == "open"]


def enroll(issue, *, explicit=False):
    if not explicit and not review_step(issue):
        return None
    if not project_settings(issue.project_id):
        return None
    review, _ = Review.objects.get_or_create(
        issue=issue, defaults={"workspace_id": issue.workspace_id, "project_id": issue.project_id}
    )
    if review.project_id != issue.project_id or review.workspace_id != issue.workspace_id:
        raise Conflict("This issue moved. Its previous project retains the QA evidence.")
    return review


def _reuse_checklist(build):
    """A restart of the same candidate can reuse its completed test plan."""
    if build.prepared_at or build.approved_at:
        return False
    inherited = build.checks.filter(revised_at=None, previous__isnull=False).values("previous__build_id")
    source = build.review.builds.filter(
        pk__in=inherited, superseded_at__isnull=False, prepared_at__isnull=False
    ).first()
    if not source or not source.evidence.get("deployed"):
        return False
    # The deployment keeps its own identity and audit trail.
    if identity({**build.evidence, "deployed": source.evidence["deployed"]}) != source.fingerprint:
        return False
    if any(
        source.evidence.get(key) != build.evidence.get(key)
        for key in ("pins", "game_version", "resource_source")
    ):
        return False
    # An unresolved lead decision must still block new claims. Do not copy
    # summaries, approvals or run reports that may refer to the old deployment.
    build.questions = source.questions
    build.prepared_at = timezone.now()
    build.save(update_fields=["questions", "prepared_at", "updated_at"])
    return True


def _retain_passes(build, source, *, exclude=()):
    """Record reuse, never fabricate a fresh submission or copy an approval."""
    passes = {}
    for row in source.records.filter(
        action__in=["passed", "carried"], test_case__status=Check.Status.PASSED,
        test_case__revised_at=None, actor__is_bot=False,
    ):
        passes.setdefault(row.test_case_id, row)
    if not passes:
        return
    records = []
    checks = []
    for check in build.checks.filter(
        previous_id__in=passes, status=Check.Status.UNTESTED, revised_at=None,
    ).exclude(signature__in=exclude).select_related("previous"):
        result = passes[check.previous_id]
        if (
            not result.actor_id or result.actor_id != check.previous.tester_id
            or check.spec != check.previous.spec
            or not covers_device(check.spec["platform"], result.details)
            or not result.details.get("client_version")
        ):
            continue
        check.status = Check.Status.PASSED
        check.tester_id = result.actor_id
        checks.append(check)
        details = dict(result.details)
        details.setdefault("source_at", result.at.isoformat())
        details.setdefault("source_build", str(source.pk))
        details.setdefault("source_record", str(result.pk))
        records.append(Record(
            build=build, test_case=check, actor_id=result.actor_id, asset_id=result.asset_id,
            action="carried", details=details,
        ))
    Check.objects.bulk_update(checks, ["status", "tester"])
    Record.objects.bulk_create(records)


def _start_build(review, report, fingerprint, *, impact=None, policy=None):
    latest = review.builds.order_by("-verified_at").first()
    if latest and latest.superseded_at is None:
        if latest.fingerprint == fingerprint and impact is None:
            # CI status, reviews and the automated run may finish after the server boots.
            if latest.evidence != report:
                old_run = latest.evidence.get("run") or {}
                if old_run.get("id") and old_run["id"] != (report.get("run") or {}).get("id"):
                    Record.objects.get_or_create(build=latest, action="bot run", details={"run": old_run})
                latest.evidence = report
                latest.save(update_fields=["evidence"])
            # Also recover an inherited checklist left awaiting an earlier job.
            reused = _reuse_checklist(latest)
            if reopen_mismatches(latest) or reused:
                signal(review)
            return latest
        if latest.questions:
            from .lead_request import close_request

            close_request(latest, "This preview has been replaced. See the current QA checklist.")
        latest.superseded_at = timezone.now()
        latest.save(update_fields=["superseded_at"])
    new = Build.objects.create(review=review, fingerprint=fingerprint, evidence=report)
    if latest and impact is not None and latest.prepared_at and latest.checks.filter(revised_at=None).exists():
        exclude = tracking.inherit(new, latest, impact, policy)
        _retain_passes(new, latest, exclude=exclude)
        Record.objects.create(build=new, action="prepared", details={
            "source_build": str(latest.pk), "checks": new.checks.count(), "detail": new.change,
        })
        return new
    if latest:
        changed = set()
        if latest.evidence["beh"] != report["beh"]:
            changed.update(("coding", "investigation"))
        if latest.evidence["res"] != report["res"]:
            changed.update(("modeling", "res-integration", "assets"))
        for previous in latest.checks.filter(revised_at__isnull=True):
            # An actual candidate change requires fresh coverage. Exceptions never transfer.
            needs_retest = (
                previous.status in (Check.Status.FAILED, Check.Status.BLOCKED, Check.Status.RETEST)
                or (previous.status == Check.Status.CLAIMED and previous.requested_tester_id is not None)
                or (previous.status == Check.Status.PASSED and previous.spec["target"] in changed)
            )
            Check.objects.create(
                build=new,
                previous=previous,
                spec=previous.spec,
                signature=previous.signature,
                status=Check.Status.RETEST if needs_retest else Check.Status.UNTESTED,
                requested_tester_id=(previous.tester_id or previous.requested_tester_id) if needs_retest else None,
                bug_id=previous.bug_id if needs_retest else None,
            )
        if _reuse_checklist(new):
            _retain_passes(new, latest)
    return new


def refresh(issue_id, *, quick=False):
    """Take the network sample outside locks, then fence late observations and changed plans."""
    review = scoped_reviews().filter(pk=issue_id).first()
    if not review or pause_reason(review):
        return None
    start = timezone.now()
    config = project_settings(review.project_id)
    plan = _plan(review.issue)
    refs = []
    impact = None
    prior = None
    following = False
    try:
        refs = _references(review.issue)
        beta = beta_review(config, issue_id)
        following = bool(beta and beta.get("follow_main") is True)
        previous = review.observation
        if following:
            prior = review.builds.filter(superseded_at=None).first()
            previous = prior.evidence if prior else {}
            if (
                not prior or not beta_matches(config, issue_id, previous)
                or refs != [(item["role"], item["number"]) for item in previous.get("prs", [])]
            ):
                raise Unavailable("BETA tracking needs the original verified review and its source links.")
        report, reason = observe(config, refs, previous, quick, beta)
        if following and not reason:
            report["plan"] = plan
            # The manager may learn a runtime version or a dependency can change
            # independently of the pack timestamp. Never overwrite old evidence.
            if identity(report) != prior.fingerprint or any(
                previous.get(key) != report.get(key) for key in ("pins", "resource_source", "game_version")
            ):
                impact = tracking.compare(config, previous, report)
            elif "beta_impact" in previous:
                report["beta_impact"] = previous["beta_impact"]
    except Unavailable as exc:
        report, reason = {"prs": []}, str(exc)
    with transaction.atomic():
        review = scoped_reviews().select_for_update(of=("self",)).filter(pk=issue_id).first()
        if not review or pause_reason(review):
            return None
        if review.checked_at and review.checked_at > start:
            return review.builds.filter(superseded_at=None).first() if not review.reason else None
        if not reason:
            try:
                if (
                    refs != _references(review.issue)
                    or _plan(review.issue) != plan
                    or beta != beta_review(project_settings(review.project_id), issue_id)
                    or (following and not review.builds.filter(pk=prior.pk, superseded_at=None).exists())
                ):
                    reason = "The plan or linked pull requests changed. Check the preview again."
                elif following:
                    tracking.advance_links(review.issue, refs, report)
            except Unavailable as exc:
                reason = str(exc)
        report["plan"] = plan
        if not reason and not any(role == "res" for role, _ in refs):
            visual = FlowStep.objects.filter(
                issue_id__in=scope(review.issue), key__in=["modeling", "res-integration", "assets"]
            )
            if visual.exists():
                reason = "Link the RES pull request before testing new assets."
        changed = report != review.observation or review.reason != reason
        review.observation = report
        review.checked_at = start
        review.reason = reason
        review.save(update_fields=["checked_at", "reason", "observation"])
        if changed:
            signal(review)
        if reason:
            return None
        return _start_build(review, report, identity(report), impact=impact, policy=config.get("beta_policy"))


def still_current(review, build):
    if build.superseded_at or not build.review_id == review.issue_id:
        return False
    if review.reason or review.observation.get("plan") != _plan(review.issue):
        return False
    try:
        if not beta_matches(project_settings(review.project_id), review.issue_id, build.evidence):
            return False
        refs = _references(review.issue)
    except Unavailable:
        return False
    return bool(refs) and refs == [(row["role"], row["number"]) for row in build.evidence.get("prs", [])]
