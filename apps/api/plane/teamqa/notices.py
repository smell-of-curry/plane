# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Bounded QA coordination. Every send is conditional on current membership and coverage."""

from datetime import datetime, time, timedelta
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from django.conf import settings
from django.db import transaction
from django.utils import timezone

from plane.team.models import Profile
from plane.teamflow.access import active_members
from plane.utils.workspace_links import workspace_web_url

from .access import module_links, roster, scoped_reviews, unavailable
from .connectors import Unavailable, beta_review, clean, project_settings
from .coverage import OPEN, publish, request_testers
from .coverage import available as _available
from .coverage import qualified as _qualified
from .models import Build, Check, Notice
from .outcomes import release_stale_claims
from .service import still_current


def working_minutes(start, stop):
    """Weekdays 09–17 in the tester's local timezone, with no elapsed-time weekend reminders."""
    total = 0
    day = start.date()
    while day <= stop.date() and total < 24 * 60:
        if day.weekday() < 5:
            opening = datetime.combine(day, time(9), tzinfo=stop.tzinfo)
            closing = datetime.combine(day, time(17), tzinfo=stop.tzinfo)
            start_at, end_at = max(start, opening), min(stop, closing)
            total += max(0, int((end_at - start_at).total_seconds() // 60))
        day += timedelta(days=1)
    return total


def _local(user, profile, now):
    try:
        return now.astimezone(ZoneInfo((profile and profile.timezone) or user.user_timezone or "UTC"))
    except (ValueError, ZoneInfoNotFoundError):
        return now


def _for_tester(checks, uid, ready):
    """Open checks this tester should act on: their own requests, else ones no available tester was asked for."""
    mine = [c for c in checks if c.requested_tester_id == uid]
    return mine or [c for c in checks if c.requested_tester_id not in ready]


def _notifications_enabled(review, build, config):
    if config.get("notifications") is not True:
        return False
    if build.evidence.get("server") != "BETA":
        return True
    try:
        entry = beta_review(config, review.issue_id)
    except Unavailable:
        return False
    return bool(entry and entry.get("notifications") is True)


def _delay(config):
    minutes = config.get("reminder_minutes", 120)
    if isinstance(minutes, int) and not isinstance(minutes, bool) and 0 < minutes <= 1440:
        return minutes
    return None


def _once(build, purpose, text, recipient=None):
    from plane.team.agents import post_group
    from plane.team.delivery import notify

    scope = build.review
    destination = str(recipient) if recipient else "group"
    key = f"qa:{build.id}:{purpose}:{destination}"
    receipt, created = Notice.objects.get_or_create(key=key, defaults={"build": build})
    if not created:
        return
    args = str(scope.workspace_id), str(scope.project_id)
    if recipient:
        sent = notify(*args, str(recipient), "qa", text, str(scope.issue_id), key)
    else:
        sent = post_group(*args, "qa", text, str(scope.issue_id), key)
    if not sent:
        receipt.delete()


def _label(review):
    return f"{review.project.identifier}-{review.issue.sequence_id}"


def checklist_url(review):
    slug = getattr(getattr(review, "workspace", None), "slug", "") or ""
    if not slug:
        return ""
    return workspace_web_url(getattr(settings, "WEB_URL", None), slug, f"/browse/{_label(review)}/#qa")


def _join_line(build):
    evidence = getattr(build, "evidence", None) or {}
    join = clean(evidence.get("join") or "")
    if join:
        return f"Join: {join}"
    server = clean(evidence.get("server") or "")
    return f"Server: {server}" if server else ""


def _devices(rows):
    devices = sorted({c.spec["platform"] for c in rows if c.spec.get("platform") and c.spec["platform"] != "Any"})
    return ", ".join(devices) or "Any device"


def _action(rows, limit=140):
    for row in rows or []:
        action = clean((getattr(row, "spec", None) or {}).get("action"), limit)
        if action:
            return action
    return ""


def _copy(*parts):
    """Single newlines: chat uses pre-wrap; alert lists collapse or clamp whitespace."""
    return "\n".join(part.strip() for part in parts if part and str(part).strip())


def staff_copy(review, build, rows):
    coverage = _devices(rows)
    return _copy(
        _label(review),
        _action(rows),
        f"{len(rows)} open · {coverage}",
        _join_line(build),
        "Claim a check for your device in QA and record what you saw.",
        checklist_url(review),
    )


def request_copy(review, build, rows):
    platforms = ", ".join(sorted({c.spec["platform"] for c in rows}))
    return _copy(
        _label(review),
        _action(rows),
        f"Checks requested from you: {len(rows)} ({platforms})",
        _join_line(build),
        "Claim one in QA.",
        checklist_url(review),
    )


def retest_copy(review, build, devices, asked=None, *, affected=None):
    extra = f" Untested checks also requested from you: {len(asked)}." if asked else ""
    return _copy(
        _label(review),
        _action(affected or asked or []),
        f"Ready for your {', '.join(sorted(devices))} retest.{extra}",
        _join_line(build),
        "Claim the retest in QA.",
        checklist_url(review),
    )


def unclaimed_copy(review, build, rows, asked):
    if asked:
        body = f"{asked} checks requested from you still unclaimed · {_devices(rows)}"
        step = "Claim one in QA."
    else:
        body = f"Still needs a tester on {_devices(rows)}."
        step = "Claim a check in QA."
    return _copy(_label(review), _action(rows), body, _join_line(build), step, checklist_url(review))


def due_copy(review, build, milestone, rows=None):
    device = f" on {_devices(rows)}" if rows else ""
    return _copy(
        _label(review),
        f"Your checks{device} are due {milestone}.",
        "Record the results or release them in QA.",
        checklist_url(review),
    )


def coverage_copy(review, build, count, milestone):
    return _copy(
        _label(review),
        f"{count} {'check' if count == 1 else 'checks'} still open for {milestone}.",
        "Review QA coverage.",
        checklist_url(review),
    )


def failure_copy(review, build, row):
    spec = getattr(getattr(row, "test_case", None), "spec", None) or {}
    action = clean(spec.get("action"), 140)
    platform = spec.get("platform") or "your device"
    headline = f"Check {row.action} on {platform}."
    return _copy(_label(review), headline, action, "Open the QA evidence.", checklist_url(review))


def questions_copy(review, build):
    return _copy(
        _label(review),
        "QA needs a decision before testing.",
        "Open Review and answer.",
        checklist_url(review),
    )


def _lead_ids(review, role, active):
    from plane.team.agents import agent_for

    if role:
        user = agent_for(str(review.workspace_id), str(review.project_id), role)
        return {user.pk} if user and user.pk in active else set()
    ids = {review.project.project_lead_id}
    ids.update(module_links(review.issue).values_list("module__lead_id", flat=True))
    return {item for item in ids if item in active and not active[item].is_bot}


def _owners(review, row, active):
    from plane.db.models import IssueAssignee

    target = row.details.get("target_id")
    if target:
        owners = IssueAssignee.objects.filter(
            project_id=review.project_id, workspace_id=review.workspace_id, issue_id=target
        ).values_list("assignee_id", flat=True)
        if assigned := set(owners).intersection(active):
            return assigned
    return _lead_ids(review, None, active)


def _report_failures(review, build, active, qa):
    for row in build.records.filter(action__in=["failed", "blocked"], test_case__revised_at=None).select_related(
        "test_case"
    ):
        if row.action != row.test_case.status:
            continue
        message = failure_copy(review, build, row)
        for recipient in _owners(review, row, active).union(qa):
            _once(build, f"failure-{row.pk}", message, recipient)


def _beta_retests(build):
    """An empty impact is a tracked deployment with nothing new to announce."""
    impact = (getattr(build, "evidence", None) or {}).get("beta_impact")
    return None if impact is None else set(impact.get("retests", []))


def _reminder_rows(build, rows):
    """A deployment must not start fresh reminder clocks for unrelated inherited work."""
    available = [row for row in rows if row.status in OPEN]
    affected = _beta_retests(build)
    if affected is None:
        return available
    inherited = {
        row.pk for row in available
        if row.signature not in affected and (row.status == Check.Status.RETEST or row.previous_id)
    }
    if not inherited:
        return available
    # A lead can revise a check or explicitly reopen a result after this deployment.
    inherited.difference_update(
        build.records.filter(
            test_case_id__in=inherited, actor__isnull=False, action__in=["add", "revise", "retest"]
        ).values_list("test_case_id", flat=True)
    )
    return [row for row in available if row.pk not in inherited]


def _retests(rows, testers, profiles, signatures=None):
    retests = {}
    for row in rows:
        if row.status != Check.Status.RETEST or (signatures is not None and row.signature not in signatures):
            continue
        recipient = row.requested_tester_id
        if recipient not in testers or not _available(profiles.get(recipient)):
            profile = profiles.get(recipient)
            alternate = profile.backup if profile else ""
            candidates = [
                uid
                for uid, user in testers.items()
                if alternate
                and alternate.casefold() in {str(uid), (user.display_name or "").casefold()}
                and _available(profiles.get(uid))
                and _qualified(profiles.get(uid), [row])
            ]
            recipient = candidates[0] if len(candidates) == 1 else None
        if recipient:
            retests.setdefault(recipient, []).append(row)
    return retests


def _invite(review, build, rows, testers, qa, profiles):
    available = [row for row in rows if row.status in OPEN]
    if not available or not testers:
        return set()
    affected = _beta_retests(build)
    retests = _retests(available, testers, profiles, affected)
    if affected is not None:
        # The inherited checklist remains visible. Only invite people with affected work.
        for recipient, checks in retests.items():
            devices = {row.spec["platform"] for row in checks}
            _once(build, "retest", retest_copy(review, build, devices, affected=checks), recipient)
        return set(retests)
    # Compare with the last build testers were told about. A build nobody heard of must not hide new scope.
    old = (
        review.builds.exclude(pk=build.pk)
        .filter(verified_at__lt=build.verified_at, notice__key__contains=":initial:")
        .first()
    )
    prior = list(old.checks.filter(revised_at=None)) if old else []
    previous = {row.signature for row in prior}
    platforms = {row.spec["platform"] for row in prior}
    added = [c for c in available if c.signature not in previous]
    new_scope = (
        not old or any(c.spec["platform"] not in platforms for c in added) or len(added) * 3 >= max(len(prior), 1)
    )
    requests = {}
    for row in available:
        if row.status == Check.Status.UNTESTED and row.requested_tester_id in testers:
            requests.setdefault(row.requested_tester_id, []).append(row)
    invited = set(retests)
    if new_scope:
        text = staff_copy(review, build, available)
        _once(build, "initial", text)
        # A targeted retest replaces the generic invitation, even on later coordinator runs.
        prior_retests = {
            key.rsplit(":", 1)[-1]
            for key in Notice.objects.filter(build=build, key__contains=":retest:").values_list("key", flat=True)
        }
        # The group post is silent. Ping the people asked; the whole roster only when nobody could be asked.
        busy = {row.tester_id for row in rows if row.status == Check.Status.CLAIMED}
        audience = set(requests)
        if not audience and not busy:
            audience = set(testers).union(qa)
        audience -= busy.union(retests)
        for recipient in audience:
            if str(recipient) not in prior_retests:
                asked = requests.get(recipient)
                _once(build, "initial", request_copy(review, build, asked) if asked else text, recipient)
        invited |= audience
    for recipient, checks in retests.items():
        devices = {row.spec["platform"] for row in checks}
        _once(build, "retest", retest_copy(review, build, devices, requests.get(recipient)), recipient)
    return invited


def _invitation_times(build, testers, invited):
    # A checklist can wait for a decision for days. Count from when a tester can act.
    ready = build.prepared_at or build.verified_at
    answer = build.records.filter(action="clarify").values_list("at", flat=True).first()
    if answer:
        ready = max(ready, answer)
    # A missing receipt on a targeted invitation means it needs a retry before a reminder.
    starts = {str(uid): ready for uid in testers if uid not in invited}
    for key, sent_at in Notice.objects.filter(build=build).values_list("key", "created_at"):
        _, purpose, destination = key.rsplit(":", 2)
        if purpose in ("initial", "retest"):
            starts[destination] = max(starts.get(destination, ready), sent_at)
    return starts


def _follow_up(build, purpose, uid, text, local):
    """Follow up once per working day, starting at least one working shift after the last notice."""
    last = (
        Notice.objects.filter(build=build, key__startswith=f"qa:{build.pk}:{purpose}", key__endswith=f":{uid}")
        .order_by("-created_at")
        .first()
    )
    if last:
        previous = last.created_at.astimezone(local.tzinfo)
        if previous.date() >= local.date() or working_minutes(previous, local) < 480:
            return
        purpose = f"{purpose}-{local.date().isoformat()}"
    _once(build, purpose, text, uid)


def _remind(review, build, rows, active, testers, profiles, delay, starts):
    current = timezone.now()
    assigned = {row.tester_id for row in rows if row.status == Check.Status.CLAIMED}
    open_checks = _reminder_rows(build, rows)
    milestone = review.issue.target_date
    ready = {uid for uid in testers if _available(profiles.get(uid))}
    for uid, person in testers.items():
        profile = profiles.get(uid)
        local = _local(person, profile, current)
        if not _available(profile) or local.weekday() >= 5 or not 9 <= local.hour < 17:
            continue
        since = starts.get(str(uid))
        todo = _for_tester(open_checks, uid, ready)
        deadline = milestone and local.date() >= milestone - timedelta(days=1)
        if uid in assigned and deadline:
            claimed = [row for row in rows if row.status == Check.Status.CLAIMED and row.tester_id == uid]
            _once(build, "due", due_copy(review, build, milestone, claimed), uid)
        elif (
            uid not in assigned
            and since
            and _qualified(profile, todo)
            and working_minutes(since.astimezone(local.tzinfo), local) >= delay
        ):
            asked = sum(c.requested_tester_id == uid for c in todo)
            _follow_up(build, "unclaimed", uid, unclaimed_copy(review, build, todo, asked), local)
    if not milestone or not rows:
        return
    for role in ("manager", None):
        for uid in _lead_ids(review, role, active):
            local = _local(active[uid], profiles.get(uid), current)
            if local.weekday() >= 5 or not 9 <= local.hour < 17:
                continue
            if (role and local.date() >= milestone) or (not role and local.date() > milestone):
                _once(build, "coverage", coverage_copy(review, build, len(rows), milestone), uid)


def still_needed(alert):
    """Recheck the work and its audience after quiet hours, an email delay or a retry."""
    notice = (
        Notice.objects.select_related("build")
        .filter(
            key=alert.key,
            build__review_id=alert.issue_id,
            build__approved_at=None,
            build__superseded_at=None,
        )
        .first()
    )
    if not notice:
        return False
    build = notice.build
    uid = alert.recipient_id
    purpose = alert.key.split(":")[2]
    if alert.key != f"qa:{build.pk}:{purpose}:{uid}":
        return False
    review = scoped_reviews().filter(
        pk=alert.issue_id, workspace_id=alert.workspace_id, project_id=alert.project_id
    ).first()
    if not review or unavailable(review) or not still_current(review, build):
        return False
    config = project_settings(review.project_id)
    active = {item.member_id: item.member for item in active_members(review.project).select_related("member")}
    qa = _lead_ids(review, "qa", active)
    if not _notifications_enabled(review, build, config) or not qa or uid not in active:
        return False
    if purpose.startswith("failure-"):
        for row in build.records.filter(action__in=["failed", "blocked"], test_case__revised_at=None).select_related(
            "test_case"
        ):
            if f"failure-{row.pk}" == purpose and row.test_case and row.action == row.test_case.status:
                return uid in _owners(review, row, active).union(qa)
        return False
    if purpose == "questions":
        return bool(build.questions) and uid in _lead_ids(review, None, active)
    if build.questions:
        return False
    remaining = build.checks.filter(revised_at=None).exclude(status__in=[Check.Status.PASSED, Check.Status.EXCEPTION])
    if purpose.startswith("unclaimed-"):
        purpose = "unclaimed"
    if purpose in {"due", "coverage", "unclaimed"} and not _delay(config):
        return False
    profile = Profile.objects.filter(workspace_id=review.workspace_id, user_id=uid).first()
    today = _local(active[uid], profile, timezone.now()).date()
    milestone = review.issue.target_date
    if purpose == "coverage":
        return bool(milestone and remaining.exists()) and (
            (today >= milestone and uid in _lead_ids(review, "manager", active))
            or (today > milestone and uid in _lead_ids(review, None, active))
        )
    testers = {item.member_id: item.member for item in roster(review.issue)}
    if uid not in testers or not _available(profile):
        return False
    claimed = remaining.filter(status=Check.Status.CLAIMED, tester_id=uid).exists()
    if purpose == "due":
        return claimed and bool(milestone and today >= milestone - timedelta(days=1))
    available = list(remaining.filter(status__in=OPEN))
    profiles = {p.user_id: p for p in Profile.objects.filter(workspace_id=review.workspace_id, user_id__in=active)}
    if purpose == "retest":
        return uid in _retests(available, testers, profiles, _beta_retests(build))
    if purpose == "initial" and _beta_retests(build) is not None:
        return False
    if purpose == "unclaimed":
        available = _reminder_rows(build, available)
    todo = _for_tester(available, uid, {item for item in testers if _available(profiles.get(item))})
    if purpose == "unclaimed":
        return not claimed and _qualified(profile, todo)
    return purpose == "initial" and not claimed and bool(todo)


@transaction.atomic
def coordinate(build_id):
    review_id = Build.objects.filter(id=build_id).values_list("review_id", flat=True).first()
    review = scoped_reviews().select_for_update(of=("self",)).filter(pk=review_id).first()
    if not review or unavailable(review):
        return
    build = Build.objects.select_for_update().filter(pk=build_id, approved_at=None, superseded_at=None).first()
    if not build or not still_current(review, build):
        return
    release_stale_claims(review, build)
    config = project_settings(review.project_id)
    if not _notifications_enabled(review, build, config):
        return
    active = {item.member_id: item.member for item in active_members(review.project).select_related("member")}
    testers = {item.member_id: item.member for item in roster(review.issue)}
    profiles = {p.user_id: p for p in Profile.objects.filter(workspace_id=review.workspace_id, user_id__in=active)}
    qa = _lead_ids(review, "qa", active)
    if not qa:
        return
    _report_failures(review, build, active, qa)
    if build.questions:
        from .lead_request import ask_lead

        if not ask_lead(review, build, active):
            for uid in _lead_ids(review, None, active):
                _once(build, "questions", questions_copy(review, build), uid)
        return
    request_testers(review, build, testers, profiles)
    publish(review, build, testers, profiles, next(iter(qa)))
    remaining = list(
        build.checks.filter(revised_at=None).exclude(status__in=[Check.Status.PASSED, Check.Status.EXCEPTION])
    )
    if not remaining:
        return
    invited = _invite(review, build, remaining, testers, qa, profiles)
    if delay := _delay(config):
        starts = _invitation_times(build, testers, invited)
        _remind(review, build, remaining, active, testers, profiles, delay, starts)
