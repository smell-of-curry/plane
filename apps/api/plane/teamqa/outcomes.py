# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Test outcomes, linked regressions and targeted rework in the same transaction."""

from html import escape

from django.db.models import Q
from django.utils import timezone
from rest_framework.exceptions import ValidationError

from plane.db.models import Issue, IssueActivity, IssueAssignee, IssueRelation, ModuleIssue, State
from plane.db.models.state import StateGroup
from plane.teamflow.graph import add_relations
from plane.teamflow.models import FlowStep

from .access import Conflict, feature, module_links, roster, scope
from .connectors import clean
from .devices import covers_device
from .models import Check, Record
from .validation import TestResult, evidence, validated


def move(issue, group, actor):
    if issue.state and issue.state.group in (group, StateGroup.CANCELLED):
        return
    state = State.objects.filter(project_id=issue.project_id, group=group).order_by("sequence").first()
    if not state:
        raise Conflict("A lead must configure the target progress state for this project.")
    previous = issue.state
    issue.state = state
    issue.updated_by = actor
    issue.save(update_fields=["state", "updated_by", "updated_at"], disable_auto_set_user=True)
    IssueActivity.objects.create(
        project=issue.project,
        issue=issue,
        actor=actor,
        verb="updated",
        field="state",
        old_value=previous.name if previous else None,
        old_identifier=previous.id if previous else None,
        new_value=state.name,
        new_identifier=state.id,
        comment="updated the state to",
        epoch=timezone.now().timestamp(),
    )


def _target(review, check, requested, can_manage):
    issue = review.issue
    candidates = (
        Issue.issue_objects.select_for_update(of=("self",))
        .filter(project_id=issue.project_id, workspace_id=issue.workspace_id, id__in=scope(issue))
        .exclude(Q(id=issue.pk) | Q(state__group=StateGroup.CANCELLED))
    )
    if requested:
        if not can_manage:
            raise ValidationError("A lead must confirm a different implementation item.")
        target = candidates.filter(pk=requested).first()
        if not target:
            raise ValidationError("Choose an active step within this module.")
        return target
    # Only a pre-existing, unambiguous step is eligible. A plain title never grants automation.
    steps = FlowStep.objects.filter(
        key=check.spec["target"], module_id__in=module_links(issue).values("module_id")
    ).values("issue_id")
    matches = list(candidates.filter(id__in=steps)[:2])
    return matches[0] if len(matches) == 1 else None


def _bug(review, build, check, actor, details, requested, target):
    issue = review.issue
    candidates = Issue.issue_objects.filter(workspace_id=issue.workspace_id, project_id=issue.project_id).exclude(
        Q(id=issue.pk) | Q(state__group__in=[StateGroup.COMPLETED, StateGroup.CANCELLED])
    )
    if target:
        candidates = candidates.exclude(pk=target.id)
    existing = requested or check.bug_id
    bug = candidates.filter(pk=existing).first() if existing else None
    if requested and not bug:
        raise ValidationError("Link an open bug on this project.")
    if not bug:
        server = build.evidence
        device = " · ".join(filter(None, (details["device"], details["device_model"], details["client_version"])))
        fields = [
            ("Review", f"{issue.project.identifier}-{issue.sequence_id}"),
            ("Test build", f"{server['server']} · BEH {server['beh']} · RES {server['res']}"),
            ("Recorded", f"{timezone.now().isoformat()} · {actor.user_timezone}"),
            ("Device", device),
            ("Setup", check.spec["setup"]),
            ("Action", check.spec["action"]),
            ("Expected", check.spec["expected"]),
            ("Observed", details["actual"]),
            ("Context", details["context"]),
        ]
        description = "".join(f"<p><strong>{key}</strong> {escape(value)}</p>" for key, value in fields if value)
        bug = Issue(
            project=issue.project,
            state=State.objects.filter(project=issue.project, group=StateGroup.UNSTARTED).first(),
            name=f"[QA] {feature(issue)} · {check.spec['action']}"[:255],
            description_html=description,
            created_by=actor,
            updated_by=actor,
        )
        bug.save(disable_auto_set_user=True)
        links = list(module_links(issue)[:2])
        if len(links) == 1:
            ModuleIssue.objects.create(issue=bug, project=issue.project, module_id=links[0].module_id)
    rows = []
    for source, relation in ((issue, "blocked_by"), (target, "relates_to")):
        if not source:
            continue
        existing = IssueRelation.objects.filter(issue=source, related_issue=bug).first()
        if existing and source.pk == issue.pk and existing.relation_type != relation:
            raise Conflict("This bug already has a different relationship. Review it before linking.")
        if not existing:
            rows.append(
                IssueRelation(
                    issue=source,
                    related_issue=bug,
                    relation_type=relation,
                    workspace_id=issue.workspace_id,
                    project_id=issue.project_id,
                    created_by=actor,
                    updated_by=actor,
                )
            )
    add_relations(rows)
    return bug


def _reopen(review, build, check, actor, details, requested_bug, requested_target, can_manage):
    from plane.teamflow.engine import request_rework

    target = _target(review, check, requested_target, can_manage)
    bug = _bug(review, build, check, actor, details, requested_bug, target)
    check.bug = bug
    details["bug_id"] = str(bug.pk)
    if target:
        details["target_id"] = str(target.pk)
        move(target, StateGroup.UNSTARTED, actor)
        if FlowStep.objects.filter(issue=target).exists():
            request_rework(target.pk, f"QA failed · {review.project.identifier}-{bug.sequence_id}", actor.pk)
    owners = IssueAssignee.objects.filter(issue_id__in=[bug.id, target.pk if target else None])
    details["owners"] = [str(owner) for owner in owners.values_list("assignee_id", flat=True).distinct()]


def _check_details(issue, payload):
    data = validated(TestResult, payload)
    asset = evidence(issue, data.pop("evidence_id", None))
    bug_id = data.pop("bug_id", None)
    identifier = data.pop("bug_identifier", "")
    if identifier:
        project, _, number = identifier.rpartition("-")
        if project.casefold() != issue.project.identifier.casefold() or not number.isdecimal() or len(number) > 10:
            raise ValidationError("Enter a bug identifier from this project.")
        match = (
            Issue.issue_objects.filter(
                project_id=issue.project_id, workspace_id=issue.workspace_id, sequence_id=int(number)
            )
            .values_list("id", flat=True)
            .first()
        )
        if not match or (bug_id and bug_id != match):
            raise ValidationError("Choose an existing bug from this project.")
        bug_id = match
    target_id = data.pop("target_id", None)
    for key in ("device", "device_model", "client_version", "actual", "context"):
        data[key] = clean(data[key], len(data[key]))
    return data, asset, bug_id, target_id


def test_action(review, build, actor, access, action, data):
    check = build.checks.select_for_update().filter(pk=data.get("check_id"), revised_at=None).first()
    if not check:
        raise Conflict("This check has been replaced.")
    details, asset, bug_id, target_id = _check_details(review.issue, data)
    details["timezone"] = actor.user_timezone
    if action == "context":
        if not (details["actual"] or details["context"] or asset):
            raise ValidationError("Add a note or an attachment.")
        Record.objects.create(build=build, test_case=check, actor=actor, asset=asset, action=action, details=details)
        return action
    if action == "claim":
        if check.status == Check.Status.CLAIMED and check.tester_id == actor.pk:
            return action
        if build.questions:
            raise Conflict("A lead must answer the open checklist questions before you can claim a check.")
        if check.status not in (Check.Status.UNTESTED, Check.Status.RETEST, Check.Status.BLOCKED):
            raise Conflict("This check is already claimed or complete.")
        if check.status == Check.Status.UNTESTED:
            # An initial request is spent by a claim. Left in place, a release or a new build would call it a retest.
            check.requested_tester = None
        check.tester = actor
        check.status = Check.Status.CLAIMED
        if review.issue.state.group in (StateGroup.UNSTARTED, StateGroup.BACKLOG):
            move(review.issue, StateGroup.STARTED, actor)
    elif action == "release":
        if check.status != Check.Status.CLAIMED or (check.tester_id != actor.pk and not access.manage):
            raise Conflict("Only this tester or a lead can release the claim.")
        check.tester = None
        check.status = Check.Status.RETEST if check.requested_tester_id else Check.Status.UNTESTED
    elif action == "exception":
        if not access.manage or not details["actual"]:
            raise ValidationError("A lead must record why this exception is acceptable.")
        if check.status in (Check.Status.PASSED, Check.Status.EXCEPTION):
            raise Conflict("This check is already decided.")
        check.status = Check.Status.EXCEPTION
    elif action == "retest":
        if not access.manage or not details["actual"]:
            raise ValidationError("A lead must record why this check needs another attempt.")
        if check.status not in (Check.Status.PASSED, Check.Status.EXCEPTION, Check.Status.BLOCKED):
            raise Conflict("A failed test needs a new verified build.")
        check.requested_tester_id = check.tester_id
        check.tester = None
        check.status = Check.Status.RETEST
    else:
        if check.status != Check.Status.CLAIMED or check.tester_id != actor.pk:
            raise Conflict("Claim this check first.")
        if action in ("failed", "passed") and (not details["device"] or not details["client_version"]):
            raise ValidationError("Include the device and client version used.")
        if action in ("failed", "blocked") and not details["actual"]:
            raise ValidationError("Describe what happened or what prevented testing.")
        if action == "failed":
            _reopen(review, build, check, actor, details, bug_id, target_id, access.manage)
        if action == "passed" and not covers_device(check.spec["platform"], details):
            # Partial is evidence, never a terminal workflow state. Return this
            # check to the pool so a qualified tester can claim it immediately.
            action = "partial"
            check.status = Check.Status.UNTESTED
            check.tester = None
            check.requested_tester = None
        else:
            check.status = action
    check.save(update_fields=["status", "tester", "requested_tester", "bug"])
    Record.objects.create(
        actor=actor,
        test_case=check,
        build=build,
        action=action,
        details=details,
        asset=asset,
    )
    outstanding = build.checks.filter(revised_at=None).exclude(status__in=[Check.Status.PASSED, Check.Status.EXCEPTION])
    if (
        outstanding.exists()
        and not outstanding.exclude(status__in=[Check.Status.FAILED, Check.Status.BLOCKED]).exists()
    ):
        move(review.issue, StateGroup.UNSTARTED, actor)
    return action


def release_stale_claims(review, build):
    from .access import permissions

    eligible = set(roster(review.issue).values_list("member_id", flat=True))
    for check in build.checks.select_related("tester").filter(status=Check.Status.CLAIMED, revised_at=None):
        if check.tester_id in eligible:
            continue
        if check.tester and _authorized_manager(review.issue, check.tester, permissions):
            continue
        check.status = Check.Status.RETEST if check.requested_tester_id else Check.Status.UNTESTED
        check.tester = None
        check.save(update_fields=["status", "tester"])
        Record.objects.create(build=build, test_case=check, action="claim revoked")


def _authorized_manager(issue, user, authorize):
    from rest_framework.exceptions import PermissionDenied

    try:
        return authorize(issue, user).manage
    except PermissionDenied:
        return False
