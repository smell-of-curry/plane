# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Who each untested check is asked of, and a project-safe summary of that coverage. A request is never a claim."""

from collections import Counter

from plane.team.models import Update

from .access import signal
from .connectors import clean, digest
from .models import Check, Notice, Record

OPEN = (Check.Status.RETEST, Check.Status.UNTESTED)


def available(profile):
    return not profile or profile.availability.casefold().strip() not in {
        "away",
        "offline",
        "vacation",
        "unavailable",
        "out of office",
    }


def qualified(profile, checks):
    devices = {str(item).casefold() for item in ((profile and profile.devices) or [])}
    return any(c.spec["platform"] == "Any" or c.spec["platform"].casefold() in devices for c in checks)


def _load(project_id):
    """Open work each tester already holds or has been asked for, on the project's current builds."""
    rows = Check.objects.filter(
        build__review__project_id=project_id,
        build__superseded_at=None,
        build__approved_at=None,
        revised_at=None,
        status__in=[*OPEN, Check.Status.CLAIMED],
    ).values_list("status", "tester_id", "requested_tester_id")
    return Counter(tester if status == Check.Status.CLAIMED else asked for status, tester, asked in rows)


def request_testers(review, build, testers, profiles):
    """Spread open checks over available, equipped roster testers. A request that still fits stays put.

    Only the review is locked, so two reviews coordinating at once can skew the balance slightly.
    """
    checks = list(build.checks.filter(revised_at=None, status__in=OPEN))
    # Do not hand a check straight back to someone who released it.
    released = set(Record.objects.filter(build=build, action="release").values_list("test_case_id", "actor_id"))
    able = {
        check.pk: [
            uid
            for uid in testers
            if (check.pk, uid) not in released
            and available(profiles.get(uid))
            and qualified(profiles.get(uid), [check])
        ]
        for check in checks
    }
    stale = [check for check in checks if check.requested_tester_id not in able[check.pk]]
    # A failure on another platform is useful evidence, but that reporter may
    # not own the requested device. Preserve original retest requests when
    # the tester has no device profile or an explicit backup is handling it.
    stale = [
        check
        for check in stale
        if check.status != Check.Status.RETEST
        or not check.requested_tester_id
        or (
            (profile := profiles.get(check.requested_tester_id))
            and profile.devices
            and not qualified(profile, [check])
        )
    ]
    load = _load(review.project_id)
    for check in stale:
        load[check.requested_tester_id] -= 1
    # Fewest candidates first, so flexible checks do not use up the only tester with a rare device.
    for check in sorted(stale, key=lambda row: len(able[row.pk])):
        uid = min(able[check.pk], key=lambda item: (load[item], str(item)), default=None)
        load[uid] += 1
        if uid != check.requested_tester_id:
            check.requested_tester_id = uid
            check.save(update_fields=["requested_tester"])


def _platforms(counts):
    return ", ".join(f"{name} ×{count}" for name, count in sorted(counts.items())) or "none"


def coverage_digest(server, total, passed, excepted, claimed, failed, blocked, covered, unsupported):
    """Project-feed QA summary. Feed already shows the work item; keep counts testers scan."""
    lines = [
        f"QA on {clean(server)}",
        f"{passed}/{total} passed · {excepted} excepted · {claimed} in progress · "
        f"{failed} failed · {blocked} blocked.",
        f"Requested or testing: {_platforms(covered)}.",
    ]
    if unsupported:
        lines.append(f"No available tester: {_platforms(unsupported)}.")
    if total > passed + excepted + failed + blocked + claimed:
        lines.append("Open QA to claim a remaining check.")
    return "\n".join(lines)


def publish(review, build, testers, profiles, author_id):
    """Post to the project feed only when coverage, failures or a quarter of progress changes. No names or join."""
    checks = list(build.checks.filter(revised_at=None))
    if not checks:
        return
    ready = {uid for uid in testers if available(profiles.get(uid))}
    covered, unsupported = Counter(), Counter()
    for check in checks:
        platform = check.spec["platform"]
        if check.status == Check.Status.CLAIMED or (check.status in OPEN and check.requested_tester_id in ready):
            covered[platform] += 1
        elif check.status in OPEN and not any(qualified(profiles.get(uid), [check]) for uid in ready):
            unsupported[platform] += 1
    status = Counter(check.status for check in checks)
    passed, excepted = status[Check.Status.PASSED], status[Check.Status.EXCEPTION]
    failed, blocked = status[Check.Status.FAILED], status[Check.Status.BLOCKED]
    material = [
        len(checks),
        sorted(covered.items()),
        sorted(unsupported.items()),
        bool(status[Check.Status.CLAIMED]),
        failed,
        blocked,
        4 * (passed + excepted) // len(checks),
    ]
    key = f"qa:{build.pk}:update:{digest(material)[:32]}"
    receipts = Notice.objects.filter(build=build, key__contains=":update:")
    if receipts.filter(key=key).exists():
        return
    if build.evidence.get("beta_impact") is not None and not receipts.exists():
        # A restarted instance with identical coverage does not need another
        # project feed post. Look through consecutive silent deployments.
        last = (
            Notice.objects.filter(build__review=review, key__contains=":update:")
            .order_by("-created_at").values_list("key", flat=True).first()
        )
        if last and last.rsplit(":", 1)[1] == key.rsplit(":", 1)[1]:
            return
    # Only the latest summary is remembered, so a state that returns is reported again.
    receipts.delete()
    Notice.objects.create(key=key, build=build)
    Update.objects.create(
        project=review.project,
        author_id=author_id,
        item=review.issue,
        kind="qa",
        text=coverage_digest(
            build.evidence["server"],
            len(checks),
            passed,
            excepted,
            status[Check.Status.CLAIMED],
            failed,
            blocked,
            covered,
            unsupported,
        ),
    )
    signal(review)
