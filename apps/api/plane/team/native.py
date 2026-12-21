# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Catch-up bridge from Plane notifications into Team alerts.

Plane already owns mail for assignment, mention, and review. This module
creates Team alerts for in-app and mobile push, then keeps read markers in
sync. It never sends a second email for those events.
"""

import logging
import os
from datetime import datetime, timedelta, timezone as dt_timezone
from uuid import UUID

from django.db.models import Q
from django.utils import timezone

from plane.db.models import Issue, Notification, Project, User, Workspace
from plane.db.models.state import StateGroup

from .access import active, project_ids, refresh
from .delivery import notify
from .models import Alert

logger = logging.getLogger("plane.worker")

KEY_PREFIX = "native:"
WINDOW = timedelta(hours=24)
BATCH = 100
SCAN = 500
EXAMINE = 5000
COPY = {
    "assignment": "You were assigned a work item",
    "mention": "You were mentioned",
    "review": "Review requested",
}


def sweep():
    """Create missing native alerts and advance linked read markers.

    Intended for Celery every 30 seconds. Requires TEAM_NATIVE_SINCE as an
    explicit UTC ISO timestamp. Missing or invalid cutoff is a no-op so the
    first run never touches historical notifications.
    """
    since = _since()
    if since is None:
        return 0
    created = _ingest(since)
    synced = _sync_reads(since)
    return created + synced


def mark_seen(target):
    """Advance the linked read marker immediately after a mark-read action.

    Accepts a Notification, an Alert, or a notification UUID. Only moves
    unread → read. Does not create alerts and does not reopen read items.
    """
    since = _since()
    if since is None or target is None:
        return False
    notification, alert = _pair(target)
    if notification is None and alert is None:
        return False
    if notification is not None:
        notification.refresh_from_db()
    if alert is not None:
        alert.refresh_from_db()
    if notification is not None and notification.created_at < since:
        return False
    if alert is not None and alert.created_at < since:
        return False
    changed = _advance(notification, alert)
    if changed:
        workspace_id = alert.workspace_id if alert is not None else notification.workspace_id
        recipient_id = alert.recipient_id if alert is not None else notification.receiver_id
        refresh(workspace_id, [recipient_id])
    return changed


def _ingest(since):
    floor = max(since, timezone.now() - WINDOW)
    now = timezone.now()
    rows = (
        Notification.objects.filter(created_at__gte=floor, entity_name="issue", read_at__isnull=True)
        .filter(Q(archived_at__isnull=True))
        .filter(Q(snoozed_till__isnull=True) | Q(snoozed_till__lte=now))
        .filter(
            Q(sender__icontains="mentioned")
            | Q(sender__icontains="review")
            | Q(data__issue_activity__field="assignees")
            | Q(data__issue_activity__field="review")
        )
        .select_related("workspace", "project", "receiver", "triggered_by")
        .order_by("created_at")
    )
    bridged = {
        _notification_id(key)
        for key in Alert.objects.filter(key__startswith=KEY_PREFIX, created_at__gte=since).values_list("key", flat=True)
    }
    bridged.discard(None)
    if bridged:
        rows = rows.exclude(id__in=bridged)
    created = 0
    examined = 0
    for notification in rows.iterator():
        examined += 1
        if examined > EXAMINE or created >= BATCH:
            break
        if _bridge(notification):
            created += 1
    return created


def _bridge(notification):
    kind = _kind(notification)
    if kind is None:
        return False
    if not _visible(notification):
        return False
    key = f"{KEY_PREFIX}{notification.id}"
    existing = Alert.objects.filter(
        workspace_id=notification.workspace_id, recipient_id=notification.receiver_id, key=key
    ).first()
    if existing:
        _silence_email(existing)
        return False
    alert = notify(
        notification.workspace_id,
        notification.project_id,
        notification.receiver_id,
        kind,
        _text(notification, kind),
        notification.entity_identifier,
        key,
    )
    if alert is None:
        return False
    _silence_email(alert)
    if notification.read_at and not alert.read_at:
        Alert.objects.filter(pk=alert.pk, read_at__isnull=True).update(read_at=notification.read_at)
    return True


def _sync_reads(since):
    changed = 0
    unread_alerts = Alert.objects.filter(
        key__startswith=KEY_PREFIX, created_at__gte=since, read_at__isnull=True
    ).order_by("created_at")[:SCAN]
    for alert in unread_alerts:
        notification = _linked_notification(alert, since)
        if notification is None or not notification.read_at:
            continue
        if _advance(notification, alert):
            refresh(alert.workspace_id, [alert.recipient_id])
            changed += 1
    read_alerts = Alert.objects.filter(
        key__startswith=KEY_PREFIX, created_at__gte=since, read_at__isnull=False
    ).order_by("-read_at")[:SCAN]
    for alert in read_alerts:
        notification = _linked_notification(alert, since)
        if notification is None or notification.read_at:
            continue
        if _advance(notification, alert):
            refresh(alert.workspace_id, [alert.recipient_id])
            changed += 1
    return changed


def _linked_notification(alert, since):
    notification_id = _notification_id(alert.key)
    if notification_id is None:
        return None
    notification = Notification.objects.filter(pk=notification_id, receiver_id=alert.recipient_id).first()
    if notification is None or notification.created_at < since:
        return None
    return notification


def _advance(notification, alert):
    changed = False
    now = timezone.now()
    if notification is not None and alert is not None:
        if notification.read_at and not alert.read_at:
            updated = Alert.objects.filter(pk=alert.pk, read_at__isnull=True).update(
                read_at=notification.read_at, updated_at=now
            )
            if updated:
                alert.read_at = notification.read_at
                changed = True
        elif alert.read_at and not notification.read_at:
            updated = Notification.objects.filter(pk=notification.pk, read_at__isnull=True).update(
                read_at=alert.read_at
            )
            if updated:
                notification.read_at = alert.read_at
                changed = True
    return changed


def _pair(target):
    if isinstance(target, Alert):
        alert = target
        notification_id = _notification_id(alert.key)
        notification = None
        if notification_id is not None:
            notification = Notification.objects.filter(pk=notification_id, receiver_id=alert.recipient_id).first()
        return notification, alert
    notification = target if isinstance(target, Notification) else None
    if notification is None:
        notification_id = _uuid(target)
        if notification_id is None:
            return None, None
        notification = Notification.objects.filter(pk=notification_id).first()
        if notification is None:
            alert = Alert.objects.filter(pk=notification_id, key__startswith=KEY_PREFIX).first()
            if alert is None:
                return None, None
            return _pair(alert)
    alert = Alert.objects.filter(
        workspace_id=notification.workspace_id,
        recipient_id=notification.receiver_id,
        key=f"{KEY_PREFIX}{notification.id}",
    ).first()
    return notification, alert


def _kind(notification):
    sender = notification.sender or ""
    if "mentioned" in sender or "review" in sender:
        if "review" in sender and "mentioned" not in sender:
            return "review"
        return "mention"
    activity = _activity(notification)
    field = str(activity.get("field") or "")
    receiver = str(notification.receiver_id)
    new_identifier = str(activity.get("new_identifier") or "")
    if field == "assignees" and new_identifier == receiver:
        if _is_review(notification):
            return "review"
        return "assignment"
    if field == "review" or "review" in field:
        return "review"
    return None


def _is_review(notification):
    issue = _issue(notification)
    if issue is None:
        return False
    if (issue.name or "").strip().casefold() == "review":
        return True
    try:
        from plane.teamqa.models import Review

        if Review.objects.filter(pk=issue.pk).exists():
            return True
    except Exception:
        logger.warning("team native review lookup unavailable")
    try:
        from plane.teamflow.models import FlowStep

        if FlowStep.objects.filter(issue_id=issue.pk, key="review").exists():
            return True
    except Exception:
        logger.warning("team native flow lookup unavailable")
    return False


def _visible(notification):
    workspace_id = notification.workspace_id
    project_id = notification.project_id
    recipient_id = notification.receiver_id
    actor_id = notification.triggered_by_id
    if not workspace_id or not project_id or not recipient_id or not actor_id:
        return False
    if recipient_id == actor_id:
        return False
    if not Workspace.objects.filter(pk=workspace_id, deleted_at__isnull=True).exists():
        return False
    project = Project.objects.filter(
        pk=project_id, workspace_id=workspace_id, deleted_at__isnull=True, archived_at__isnull=True
    ).first()
    if project is None:
        return False
    if project_id in _private_ids():
        return False
    recipient = User.objects.filter(pk=recipient_id, is_active=True).first()
    actor = User.objects.filter(pk=actor_id, is_active=True).first()
    if recipient is None or actor is None:
        return False
    if recipient.is_bot:
        return False
    if not active(workspace_id).filter(member_id=recipient_id).exists():
        return False
    if not active(workspace_id).filter(member_id=actor_id).exists():
        return False
    allowed = {_uuid(pid) for pid in project_ids(workspace_id, recipient_id)}
    actor_allowed = {_uuid(pid) for pid in project_ids(workspace_id, actor_id)}
    if project_id not in allowed or project_id not in actor_allowed:
        return False
    issue = _issue(notification)
    if issue is None:
        return False
    if issue.workspace_id != workspace_id or issue.project_id != project_id:
        return False
    return True


def _issue(notification):
    issue_id = notification.entity_identifier
    if not issue_id:
        return None
    issue = Issue.objects.filter(pk=issue_id).select_related("state", "project").first()
    if issue is None or issue.deleted_at or issue.archived_at or issue.is_draft:
        return None
    if issue.state_id and issue.state and issue.state.group == StateGroup.TRIAGE.value:
        return None
    return issue


def _activity(notification):
    data = notification.data if isinstance(notification.data, dict) else {}
    activity = data.get("issue_activity")
    return activity if isinstance(activity, dict) else {}


def _text(notification, kind):
    issue = _issue(notification)
    label = ""
    if issue is not None:
        identifier = ""
        if issue.project_id:
            identifier = f"{issue.project.identifier}-{issue.sequence_id}"
        label = f"{identifier} {issue.name}".strip()
    copy = COPY.get(kind, "New team alert")
    return f"{copy}: {label}" if label else copy


def _silence_email(alert):
    if alert is None:
        return
    if alert.email_status == "queued":
        Alert.objects.filter(pk=alert.pk, email_status="queued").update(email_status="skipped")
        alert.email_status = "skipped"


def _since():
    raw = (os.environ.get("TEAM_NATIVE_SINCE") or "").strip()
    if not raw:
        return None
    try:
        value = datetime.fromisoformat(raw.replace("Z", "+00:00") if raw.endswith("Z") else raw)
    except ValueError:
        logger.warning("team native cutoff invalid")
        return None
    if value.tzinfo is None or value.utcoffset() != timedelta(0):
        logger.warning("team native cutoff must be explicit UTC")
        return None
    return value.astimezone(dt_timezone.utc)


def _private_ids():
    ids = set()
    for part in (os.environ.get("TEAM_PRIVATE_PROJECTS") or "").split(","):
        part = part.strip()
        if not part:
            continue
        parsed = _uuid(part)
        if parsed is not None:
            ids.add(parsed)
    return ids


def _notification_id(key):
    if not key or not str(key).startswith(KEY_PREFIX):
        return None
    return _uuid(str(key)[len(KEY_PREFIX) :])


def _uuid(value):
    if value in (None, ""):
        return None
    if isinstance(value, UUID):
        return value
    try:
        return UUID(str(value))
    except (TypeError, ValueError):
        return None
