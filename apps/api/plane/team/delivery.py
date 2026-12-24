# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Alert outbox: persist once, push when away, email or digest if still unread."""

import hashlib
import logging
import os
import re
from datetime import datetime, timedelta, timezone as dt_timezone
from smtplib import SMTPException
from uuid import UUID
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import requests
from django.conf import settings
from django.core.mail import EmailMultiAlternatives, get_connection
from django.db import IntegrityError, transaction
from django.template.loader import render_to_string
from django.utils import timezone

from plane.utils.workspace_links import workspace_web_url
from plane.app.permissions.base import ROLE
from plane.db.models import Issue, User, Workspace
from plane.license.utils.instance_value import get_email_configuration
from plane.settings.redis import redis_instance

from .access import active, project_ids, refresh, visible_rooms
from .models import Alert, Device, Message, Participant, Profile, Request
from .push_copy import qa_copy

logger = logging.getLogger("plane.worker")

EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send"
LOCK_KEY = "team:delivery:lock"
LOCK_TTL = 25
CLAIM_TTL = 90
MAX_ATTEMPTS = 8
BATCH = 100
CLOCK = re.compile(r"^([01]\d|2[0-3]):[0-5]\d$")
EMAIL_DELAY = {
    "direct": 15,
    "mention": 15,
    "assignment": 15,
    "qa": 15,
    "review": 15,
    "question": 10,
    "asset": 10,
    "decision": 10,
}
ISSUE_KINDS = {"assignment", "qa", "review"}
COPY = {
    "direct": "New direct message",
    "mention": "You were mentioned",
    "assignment": "You were assigned a work item",
    "qa": "QA needs your attention",
    "review": "Review requested",
    "question": "Question waiting",
    "asset": "Asset requested",
    "decision": "Decision needed",
}
EMAIL_INTRO = {
    "direct": "You have a new direct message",
    "mention": "A teammate mentioned you",
    "assignment": "A work item was assigned to you",
    "qa": "QA needs your attention",
    "review": "A review was requested",
    "question": "A question is waiting for you",
    "asset": "An asset was requested",
    "decision": "A decision needs your input",
}
EMAIL_BUTTON = {
    "direct": "Open message",
    "mention": "Open Team",
    "assignment": "Open work item",
    "qa": "Open checklist",
    "review": "Open work item",
    "question": "View question",
    "asset": "View request",
    "decision": "Review decision",
}
TRANSIENT = (SMTPException, OSError, TimeoutError, ConnectionError, requests.RequestException)
PENDING = ("queued", "sending")


def notify(
    workspace_id, project_id, recipient_id, kind, text, issue_id, key, message=None, *, refresh_recipient=True
):
    workspace_id = _uuid(workspace_id)
    recipient_id = _uuid(recipient_id)
    project_id = _uuid(project_id)
    issue_id = _uuid(issue_id)
    if not workspace_id or not recipient_id or not key:
        return None
    existing = Alert.objects.filter(workspace_id=workspace_id, recipient_id=recipient_id, key=key).first()
    if existing:
        return existing
    if not _allowed(workspace_id, recipient_id, project_id, issue_id, message):
        return None
    message_obj = _message(message)
    try:
        with transaction.atomic():
            alert = Alert.objects.create(
                workspace_id=workspace_id,
                recipient_id=recipient_id,
                project_id=project_id,
                issue_id=issue_id,
                message=message_obj,
                kind=(kind or "")[:32],
                text=text or "",
                key=str(key)[:256],
            )
    except IntegrityError:
        return Alert.objects.filter(workspace_id=workspace_id, recipient_id=recipient_id, key=key).first()
    if refresh_recipient:
        refresh(workspace_id, [recipient_id])
    if _gated(recipient_id):
        alert_id = alert.id
        from .tasks import send_alert

        transaction.on_commit(lambda: send_alert.delay(str(alert_id)), robust=True)
    return alert


def deliver_pending():
    if not _delivery_enabled():
        return 0
    token = os.urandom(8).hex()
    client = _redis()
    locked = False
    if client is not None:
        try:
            locked = bool(client.set(LOCK_KEY, token, nx=True, ex=LOCK_TTL))
        except Exception:
            logger.warning("team delivery lock unavailable")
            locked = True
        if not locked:
            return 0
    processed = 0
    try:
        _reclaim_stale()
        now = timezone.now()
        ids = list(
            Alert.objects.filter(due__lte=now).filter(email_status__in=PENDING).values_list("id", flat=True)[:BATCH]
        )
        ids += [
            pk
            for pk in Alert.objects.filter(due__lte=now, push_status__in=PENDING)
            .exclude(id__in=ids)
            .values_list("id", flat=True)[:BATCH]
        ]
        for alert_id in ids:
            if _deliver_alert(alert_id):
                processed += 1
        processed += _deliver_digests()
    finally:
        if client is not None and locked:
            try:
                if client.get(LOCK_KEY) in (token, token.encode()):
                    client.delete(LOCK_KEY)
            except Exception:
                logger.warning("team delivery lock release failed")
    return processed


def _deliver_alert(alert_id):
    now = timezone.now()
    with transaction.atomic():
        alert = (
            Alert.objects.select_for_update(skip_locked=True, of=("self",))
            .select_related("workspace", "message__author", "message__room", "recipient", "project", "issue")
            .filter(pk=alert_id)
            .first()
        )
        if alert is None:
            return False
        if not _gated(alert.recipient_id):
            return False
        _recover_receipt(alert)
        # A live network send can outlast the batch lock. Only the stale-claim
        # recovery above may requeue an in-flight delivery.
        if alert.push_status == "sending" or alert.email_status == "sending":
            return False
        profile = Profile.objects.filter(workspace_id=alert.workspace_id, user_id=alert.recipient_id).first()
        prefs = _prefs(profile)
        if alert.recipient and alert.recipient.is_bot:
            _skip_pending(alert, "bot")
            return True
        reason = _suppress_reason(alert)
        if reason:
            _skip_pending(alert, reason)
            return True
        if _in_quiet(profile, now):
            alert.due = _quiet_end_at(profile, now)
            alert.updated_at = now
            alert.save(update_fields=["due", "updated_at"])
            return True
        push_needed = alert.push_status in PENDING and prefs["push"]
        email_needed = alert.email_status in PENDING and prefs["email"] and not prefs["digest"]
        if alert.push_status in PENDING and not prefs["push"]:
            alert.push_status = "skipped"
        if alert.email_status in PENDING and not prefs["email"]:
            alert.email_status = "skipped"
        if alert.email_status in PENDING and prefs["digest"]:
            email_needed = False
        if not push_needed and not email_needed:
            alert.updated_at = now
            alert.save(update_fields=["push_status", "email_status", "updated_at"])
            return True
        if push_needed and _is_online(alert.workspace_id, alert.recipient_id):
            push_needed = False
        email_ready = email_needed and _email_ready(alert, now)
        if not push_needed and not email_ready:
            if alert.push_status in PENDING:
                alert.due = now
            elif email_needed and not email_ready:
                delay = EMAIL_DELAY.get(alert.kind)
                if delay:
                    alert.due = alert.created_at + timedelta(minutes=delay)
            alert.updated_at = now
            alert.save(update_fields=["push_status", "email_status", "due", "updated_at"])
            return True
        if push_needed:
            alert.push_status = "sending"
        if email_ready:
            alert.email_status = "sending"
        alert.updated_at = now
        alert.save(update_fields=["push_status", "email_status", "updated_at"])
        snapshot = _snapshot(alert, profile)

    if snapshot["push"]:
        _send_push(snapshot)
    if snapshot["email"]:
        _send_email(snapshot)
    return True


def _send_push(snapshot):
    tokens = snapshot["tokens"]
    if not tokens:
        _finish(snapshot["id"], push_status="skipped", receipt_update={"push": {"skipped": "no_tokens"}})
        return
    payload = [
        {
            "to": token,
            **snapshot["phone"],
            "data": snapshot["data"],
            "sound": "default",
        }
        for token in tokens
    ]
    try:
        response = requests.post(
            EXPO_PUSH_URL,
            json=payload,
            headers={"Accept": "application/json", "Content-Type": "application/json"},
            timeout=10,
        )
        response.raise_for_status()
        body = response.json() if response.content else {}
    except TRANSIENT as exc:
        _fail(snapshot["id"], "push", exc)
        return
    except ValueError as exc:
        _fail(snapshot["id"], "push", exc)
        return
    tickets = body.get("data") if isinstance(body, dict) else None
    if not isinstance(tickets, list):
        tickets = [body] if isinstance(body, dict) else []
    ok = 0
    permanent = 0
    stored = []
    for ticket in tickets:
        if not isinstance(ticket, dict):
            continue
        status = ticket.get("status")
        detail = (ticket.get("details") or {}).get("error")
        stored.append({"status": status, "id": ticket.get("id"), "error": detail})
        if status == "ok":
            ok += 1
        elif detail in ("DeviceNotRegistered", "InvalidCredentials"):
            permanent += 1
    if ok:
        _finish(snapshot["id"], push_status="sent", receipt_update={"push": {"tickets": stored}})
        return
    if permanent and permanent == len(stored):
        _finish(snapshot["id"], push_status="failed", receipt_update={"push": {"tickets": stored}})
        logger.warning("team delivery failed alert=%s channel=push attempts=permanent", snapshot["id"])
        return
    _fail(snapshot["id"], "push", RuntimeError("expo"))


def _send_email(snapshot):
    if not snapshot["email_to"]:
        _finish(snapshot["id"], email_status="skipped", receipt_update={"email": {"skipped": "no_address"}})
        return
    try:
        host, user, password, port, use_tls, use_ssl, from_email = get_email_configuration()
        connection = get_connection(
            host=host,
            port=int(port or 587),
            username=user,
            password=password,
            use_tls=str(use_tls) == "1",
            use_ssl=str(use_ssl) == "1",
        )
        plain = _plain_alert_body(snapshot)
        context = _single_email_context(snapshot)
        message = _team_email(
            subject=snapshot["copy"],
            plain=plain,
            context=context,
            from_email=from_email,
            to=[snapshot["email_to"]],
            connection=connection,
        )
        sent = message.send()
    except TRANSIENT as exc:
        _fail(snapshot["id"], "email", exc)
        return
    except Exception as exc:
        _fail(snapshot["id"], "email", exc)
        return
    if sent != 1:
        _fail(snapshot["id"], "email", RuntimeError("send"))
        return
    _finish(snapshot["id"], email_status="sent", receipt_update={"email": {"sent": True}})


def _deliver_digests():
    now = timezone.now()
    sent = 0
    rows = (
        Alert.objects.filter(email_status="queued", read_at__isnull=True, due__lte=now)
        .order_by()
        .values_list("workspace_id", "recipient_id")
        .distinct()[:BATCH]
    )
    for workspace_id, recipient_id in rows:
        if not _gated(recipient_id):
            continue
        profile = Profile.objects.filter(workspace_id=workspace_id, user_id=recipient_id).first()
        prefs = _prefs(profile)
        if not prefs["digest"] or not prefs["email"]:
            continue
        if _in_quiet(profile, now):
            continue
        local = _local(profile, now)
        if local.hour < 8:
            continue
        day = local.date().isoformat()
        key = f"team:digest:{workspace_id}:{recipient_id}:{day}"
        client = _redis()
        if client is None:
            continue
        try:
            if not client.set(key, "1", nx=True, ex=129600):
                continue
        except Exception:
            logger.warning("team digest lock unavailable")
            continue
        alerts = list(
            Alert.objects.select_related("workspace", "message", "message__room", "project", "issue")
            .filter(
                workspace_id=workspace_id,
                recipient_id=recipient_id,
                email_status="queued",
                read_at__isnull=True,
                due__lte=now,
            )
            .order_by("created_at")[:50]
        )
        ready = [alert for alert in alerts if _email_ready(alert, now) and not _suppress_reason(alert)]
        if not ready:
            if client is not None:
                try:
                    client.delete(key)
                except Exception:
                    pass
            continue
        user = User.objects.filter(pk=recipient_id).first()
        if user is None or not user.email or user.is_bot:
            continue
        origin = _origin()
        workspace_name = ready[0].workspace.name
        items = []
        for alert in ready:
            kind = alert.kind
            items.append(
                {
                    "copy": _copy(kind),
                    "url": _url(alert, origin),
                    "button_text": _email_button(kind),
                }
            )
        plain_lines = [f"Updates from {workspace_name} on Plane"]
        for item in items:
            plain_lines.append(f"{item['copy']}{(' ' + item['url']) if item.get('url') else ''}")
        plain_body = "\n".join(plain_lines)
        digest_context = _digest_email_context(workspace_name, items)
        try:
            host, mail_user, password, port, use_tls, use_ssl, from_email = get_email_configuration()
            connection = get_connection(
                host=host,
                port=int(port or 587),
                username=mail_user,
                password=password,
                use_tls=str(use_tls) == "1",
                use_ssl=str(use_ssl) == "1",
            )
            message = _team_email(
                subject="Plane daily digest",
                plain=plain_body,
                context=digest_context,
                from_email=from_email,
                to=[user.email],
                connection=connection,
            )
            if message.send() != 1:
                raise RuntimeError("Digest was not accepted")
        except Exception as exc:
            for alert in ready:
                _fail(alert.id, "email", exc)
            try:
                client.delete(key)
            except Exception:
                logger.warning("team digest lock release failed")
            continue
        Alert.objects.filter(pk__in=[alert.id for alert in ready], email_status="queued").update(
            email_status="sent", updated_at=now
        )
        sent += 1
        logger.info("team delivery alert=%s channel=digest status=sent", ready[0].id)
    return sent


def _qa_push(alert, identifier):
    from plane.teamqa.models import Check, Notice

    notice = Notice.objects.filter(
        key=alert.key, build__review_id=alert.issue_id,
        build__review__project_id=alert.project_id, build__review__workspace_id=alert.workspace_id,
    ).select_related("build").first()
    if not notice:
        return (*qa_copy("", identifier), "")
    build = notice.build
    purpose = alert.key.split(":")[2]
    kind = purpose.partition("-")[0]
    rows = build.checks.filter(revised_at=None)
    if kind == "failure":
        record = build.records.filter(pk=_uuid(purpose[8:]), action__in=["failed", "blocked"]).first()
        rows = rows.filter(pk=record.test_case_id) if record else rows.none()
        if record and record.action == "blocked":
            kind = "blocked"
    elif kind == "coverage":
        rows = rows.exclude(status__in=[Check.Status.PASSED, Check.Status.EXCEPTION])
    elif kind == "due":
        rows = rows.filter(status=Check.Status.CLAIMED, tester_id=alert.recipient_id)
    elif kind == "retest":
        rows = rows.filter(status=Check.Status.RETEST, requested_tester_id=alert.recipient_id)
    elif kind in ("initial", "unclaimed"):
        rows = rows.filter(status__in=[Check.Status.UNTESTED, Check.Status.RETEST])
        mine = rows.filter(requested_tester_id=alert.recipient_id)
        rows = mine if mine.exists() else rows.filter(requested_tester_id=None)
    else:
        rows = rows.none()
    platforms = list(rows.values_list("spec__platform", flat=True)[:100])
    title, body = qa_copy(kind, identifier, platforms, len(platforms))
    # Repeated nudges replace their earlier reminder. Separate failures,
    # questions and personal messages must stay individually actionable.
    replace = kind if kind in ("unclaimed", "retest", "coverage", "due") else ""
    return title, body, replace


def _phone(alert, data):
    """Build the Expo preview only after the delivery scope and quiet-hours checks."""
    identifier = ""
    if alert.issue_id and alert.project_id and alert.issue and alert.project:
        candidate = f"{alert.project.identifier}-{alert.issue.sequence_id}"
        if re.fullmatch(r"[A-Z0-9_]{1,12}-[1-9][0-9]{0,9}", candidate):
            identifier = candidate
    message = alert.message
    escalation = False
    if alert.key.startswith("coord:request:"):
        parts = alert.key.split(":")
        escalation = parts[-1] == "day2"
        if not escalation and len(parts) == 4:
            request = Request.objects.filter(
                pk=_uuid(parts[2]), issue_id=alert.issue_id, recipient_id=alert.recipient_id,
                message__room__in=visible_rooms(alert.workspace_id, alert.recipient_id),
                message__room__project_id=alert.project_id, message__deleted=False, resolved_at=None,
            ).select_related("message__author").first()
            if request:
                message = request.message
                data.update(room_id=str(message.room_id), message_id=message.pk)
    sender = ""
    if message and message.author:
        name = " ".join((message.author.display_name or "").split())
        if re.fullmatch(r"[\w .’'-]{1,36}", name) and not re.search(r"\d{7}", name):
            sender = name
    kind = alert.kind
    replace = ""
    if kind == "qa":
        title, body, replace = _qa_push(alert, identifier)
    else:
        title, body = {
            "direct": (f"Message from {sender}" if sender else "Direct message", "Open the conversation to reply."),
            "mention": ("Mention", f"{sender or 'A teammate'} mentioned you. Open the conversation."),
            "assignment": ("Assigned to you", "Review the work item and its due date."),
            "review": ("Review requested", "Check the latest changes and leave feedback."),
            "question": ("Question", f"{sender or 'A teammate'} is waiting for your answer."),
            "asset": ("Asset requested", f"{sender or 'A teammate'} needs a file. Open the request to attach it."),
            "decision": ("Decision needed", f"{sender or 'A teammate'} needs your decision."),
        }.get(kind, ("Team update", "Open Plane to see what changed."))
        if escalation:
            title, body = "Follow-up needed", "A teammate is still waiting for a response. Check who can help."
        if identifier:
            title = f"{title} · {identifier}"
    target = data.get("room_id") or data.get("issue_id") or str(alert.id)
    thread = f"{alert.workspace_id}:{alert.recipient_id}:{target}"
    payload = {"title": title, "body": body, "threadId": hashlib.sha256(thread.encode()).hexdigest()[:32]}
    if replace:
        payload["collapseId"] = payload["tag"] = f"{payload['threadId']}-{replace}"
    return payload


def _snapshot(alert, profile):
    origin = _origin()
    tokens = []
    if profile is not None:
        tokens = [
            token
            for token in Device.objects.filter(profile=profile).exclude(token="").values_list("token", flat=True)
            if token
        ]
    slug = alert.workspace.slug
    data = {"slug": slug}
    if alert.message_id:
        data["message_id"] = alert.message_id
        if alert.message and alert.message.room_id:
            data["room_id"] = str(alert.message.room_id)
    if alert.project_id:
        data["project_id"] = str(alert.project_id)
    if alert.issue_id:
        data["issue_id"] = str(alert.issue_id)
    kind = alert.kind
    if kind == "qa":
        data["kind"] = "qa"
    workspace_name = alert.workspace.name if alert.workspace_id else ""
    return {
        "id": alert.id,
        "push": alert.push_status == "sending",
        "email": alert.email_status == "sending",
        "tokens": tokens[:100],
        "phone": _phone(alert, data) if alert.push_status == "sending" and tokens else {},
        "copy": _copy(kind),
        "intro": _email_intro(kind),
        "button_text": _email_button(kind),
        "workspace_name": workspace_name,
        "data": data,
        "url": _url(alert, origin),
        "email_to": alert.recipient.email if alert.recipient_id else None,
        "kind": kind,
    }


def _cached_related(alert, name):
    cache = getattr(alert._state, "fields_cache", None) or {}
    if name in cache:
        return cache[name]
    return None


def _qa_checklist_path(alert):
    if alert.kind != "qa" or not alert.project_id or not alert.issue_id:
        return None
    project = _cached_related(alert, "project")
    issue = _cached_related(alert, "issue")
    identifier = getattr(project, "identifier", None) if project is not None else None
    sequence_id = getattr(issue, "sequence_id", None) if issue is not None else None
    if not identifier or not sequence_id:
        return None
    return f"/browse/{identifier}-{sequence_id}/#qa"


def _url(alert, origin):
    slug = alert.workspace.slug
    path = "/people/"
    qa_path = _qa_checklist_path(alert)
    if qa_path:
        path = qa_path
    elif alert.kind in ISSUE_KINDS and alert.project_id and alert.issue_id:
        path = f"/projects/{alert.project_id}/issues/{alert.issue_id}/"
    elif alert.message_id and alert.message and alert.message.room_id:
        path = f"/people/{alert.message.room_id}/?message={alert.message_id}"
    elif alert.project_id and alert.issue_id:
        path = f"/projects/{alert.project_id}/issues/{alert.issue_id}/"
    return workspace_web_url(origin, slug, path)


def _suppress_reason(alert):
    if not _is_member(alert.workspace_id, alert.recipient_id):
        return "revoked"
    if alert.project_id and alert.project_id not in {
        _uuid(pid) for pid in project_ids(alert.workspace_id, alert.recipient_id)
    }:
        return "scope"
    if alert.read_at:
        return "read"
    if alert.message_id:
        message = alert.message
        if message is None or message.deleted:
            return "gone"
        rooms = visible_rooms(alert.workspace_id, alert.recipient_id)
        if not rooms.filter(pk=message.room_id).exists():
            return "scope"
        participant = Participant.objects.filter(room_id=message.room_id, user_id=alert.recipient_id).first()
        if participant is None:
            return "scope"
        if participant.muted:
            return "muted"
        if participant.read >= message.id:
            return "read"
    if alert.issue_id:
        issue = Issue.objects.filter(pk=alert.issue_id, workspace_id=alert.workspace_id).first()
        if issue is None:
            return "gone"
        if alert.project_id and issue.project_id != alert.project_id:
            return "scope"
    if alert.key.startswith("coord:request:"):
        from .coordination import reminder_current

        if not reminder_current(alert):
            return "request_closed"
    if alert.kind == "qa" and alert.key.startswith("qa:"):
        from plane.teamqa.notices import still_needed

        if not still_needed(alert):
            return "qa_closed"
    return None


def _allowed(workspace_id, recipient_id, project_id, issue_id, message):
    if not Workspace.objects.filter(pk=workspace_id).exists():
        return False
    if not User.objects.filter(pk=recipient_id, is_active=True).exists():
        return False
    if not _is_member(workspace_id, recipient_id):
        return False
    if project_id and project_id not in {_uuid(pid) for pid in project_ids(workspace_id, recipient_id)}:
        return False
    message_obj = _message(message)
    if message is not None and message_obj is None:
        return False
    if message_obj is not None:
        if message_obj.deleted or message_obj.room.workspace_id != workspace_id:
            return False
        if not visible_rooms(workspace_id, recipient_id).filter(pk=message_obj.room_id).exists():
            return False
        if project_id and message_obj.room.project_id and message_obj.room.project_id != project_id:
            return False
    if issue_id:
        issue = Issue.objects.filter(pk=issue_id, workspace_id=workspace_id).first()
        if issue is None:
            return False
        if project_id and issue.project_id != project_id:
            return False
        if issue.project_id not in {_uuid(pid) for pid in project_ids(workspace_id, recipient_id)}:
            return False
    return True


def _is_member(workspace_id, recipient_id):
    return active(workspace_id).filter(member_id=recipient_id).exclude(role=ROLE.GUEST.value).exists()


def _skip_pending(alert, reason):
    now = timezone.now()
    fields = ["updated_at"]
    if alert.push_status in PENDING:
        alert.push_status = "skipped"
        fields.append("push_status")
    if alert.email_status in PENDING:
        alert.email_status = "skipped"
        fields.append("email_status")
    receipt = dict(alert.receipt or {})
    receipt["skipped"] = reason
    alert.receipt = receipt
    alert.updated_at = now
    fields.append("receipt")
    alert.save(update_fields=fields)
    logger.info("team delivery alert=%s channel=all status=skipped", alert.id)


def _recover_receipt(alert):
    receipt = alert.receipt or {}
    fields = []
    push = receipt.get("push") or {}
    email = receipt.get("email") or {}
    if alert.push_status in PENDING and (push.get("tickets") or push.get("skipped")):
        alert.push_status = "sent" if push.get("tickets") else "skipped"
        fields.append("push_status")
    if alert.email_status in PENDING and email.get("sent"):
        alert.email_status = "sent"
        fields.append("email_status")
    if fields:
        alert.updated_at = timezone.now()
        fields.append("updated_at")
        alert.save(update_fields=fields)


def _reclaim_stale():
    cutoff = timezone.now() - timedelta(seconds=CLAIM_TTL)
    stale = Alert.objects.filter(updated_at__lt=cutoff).filter(push_status="sending") | Alert.objects.filter(
        updated_at__lt=cutoff, email_status="sending"
    )
    for alert in stale.distinct()[:BATCH]:
        receipt = alert.receipt or {}
        fields = ["updated_at", "due"]
        push = receipt.get("push") or {}
        email = receipt.get("email") or {}
        if alert.push_status == "sending":
            alert.push_status = "sent" if push.get("tickets") else "queued"
            fields.append("push_status")
        if alert.email_status == "sending":
            alert.email_status = "sent" if email.get("sent") else "queued"
            fields.append("email_status")
        alert.updated_at = timezone.now()
        alert.due = timezone.now()
        alert.save(update_fields=fields)
        logger.info("team delivery alert=%s channel=all status=reclaimed", alert.id)


def _finish(alert_id, push_status=None, email_status=None, receipt_update=None):
    now = timezone.now()
    with transaction.atomic():
        alert = Alert.objects.select_for_update().filter(pk=alert_id).first()
        if alert is None:
            return
        receipt = dict(alert.receipt or {})
        if receipt_update:
            receipt.update(receipt_update)
        fields = ["receipt", "updated_at"]
        alert.receipt = receipt
        alert.updated_at = now
        if push_status:
            alert.push_status = push_status
            fields.append("push_status")
        if email_status:
            alert.email_status = email_status
            fields.append("email_status")
        alert.save(update_fields=fields)
    channel = "push" if push_status else "email"
    status = push_status or email_status
    logger.info("team delivery alert=%s channel=%s status=%s", alert_id, channel, status)


def _fail(alert_id, channel, exc):
    now = timezone.now()
    with transaction.atomic():
        alert = Alert.objects.select_for_update().filter(pk=alert_id).first()
        if alert is None:
            return
        alert.attempts = min(alert.attempts + 1, 32767)
        receipt = dict(alert.receipt or {})
        receipt[channel] = {"error": type(exc).__name__}
        alert.receipt = receipt
        alert.updated_at = now
        status_field = "push_status" if channel == "push" else "email_status"
        if alert.attempts >= MAX_ATTEMPTS:
            setattr(alert, status_field, "failed")
        else:
            setattr(alert, status_field, "queued")
            alert.due = now + timedelta(seconds=min(30 * (2 ** (alert.attempts - 1)), 900))
        alert.save(update_fields=["attempts", "receipt", "updated_at", "due", status_field])
    logger.warning(
        "team delivery failed alert=%s channel=%s attempts=%s error=%s",
        alert_id,
        channel,
        alert.attempts,
        type(exc).__name__,
    )


def _email_ready(alert, now):
    delay = EMAIL_DELAY.get(alert.kind)
    if not delay:
        return False
    return alert.created_at + timedelta(minutes=delay) <= now


def _prefs(profile):
    raw = (profile.preferences if profile else None) or {}
    return {
        "email": _flag(raw.get("email"), True),
        "push": _flag(raw.get("push"), True),
        "digest": _flag(raw.get("digest"), False),
        "quiet_start": raw.get("quiet_start") or "",
        "quiet_end": raw.get("quiet_end") or "",
    }


def _flag(value, default):
    if value is None or value == "":
        return default
    if isinstance(value, str):
        return value.strip().lower() not in ("0", "false", "off", "no")
    return bool(value)


def _in_quiet(profile, now):
    prefs = _prefs(profile)
    start, end = prefs["quiet_start"], prefs["quiet_end"]
    if not (CLOCK.match(start) and CLOCK.match(end)):
        return False
    local = _local(profile, now).time()
    start_t = datetime.strptime(start, "%H:%M").time()
    end_t = datetime.strptime(end, "%H:%M").time()
    if start_t == end_t:
        return False
    if start_t < end_t:
        return start_t <= local < end_t
    return local >= start_t or local < end_t


def _quiet_end_at(profile, now):
    prefs = _prefs(profile)
    local = _local(profile, now)
    end_t = datetime.strptime(prefs["quiet_end"], "%H:%M").time()
    candidate = local.replace(hour=end_t.hour, minute=end_t.minute, second=0, microsecond=0)
    if candidate <= local:
        candidate = candidate + timedelta(days=1)
    return candidate.astimezone(dt_timezone.utc)


def _local(profile, now):
    name = (profile.timezone if profile and profile.timezone else "UTC") or "UTC"
    try:
        tz = ZoneInfo(name)
    except ZoneInfoNotFoundError:
        tz = ZoneInfo("UTC")
    if timezone.is_naive(now):
        now = timezone.make_aware(now, dt_timezone.utc)
    return now.astimezone(tz)


def _is_online(workspace_id, recipient_id):
    client = _redis()
    if client is None:
        return False
    try:
        return bool(client.get(f"team:online:{workspace_id}:{recipient_id}"))
    except Exception:
        logger.warning("team delivery presence unavailable")
        return False


def _gated(recipient_id):
    raw = (os.environ.get("TEAM_DELIVERY") or "off").strip()
    if not raw or raw.lower() == "off":
        return False
    if raw.lower() == "on":
        return True
    allowed = {item.strip() for item in raw.split(",") if item.strip()}
    return str(recipient_id) in allowed


def _delivery_enabled():
    raw = (os.environ.get("TEAM_DELIVERY") or "off").strip()
    return bool(raw) and raw.lower() != "off"


def _origin():
    origin = (settings.WEB_URL or getattr(settings, "APP_BASE_URL", None) or "").rstrip("/")
    return origin or None


def _copy(kind):
    return COPY.get(kind, "New team alert")


def _email_intro(kind):
    return EMAIL_INTRO.get(kind, "You have a new team alert")


def _email_button(kind):
    return EMAIL_BUTTON.get(kind, "Open in Plane")


def _plain_alert_body(snapshot):
    lines = [snapshot["copy"]]
    name = snapshot.get("workspace_name") or ""
    if name:
        lines.append(f"Sign in to {name} on Plane to view this alert")
    link = snapshot.get("url")
    if link:
        lines.append(link)
    return "\n\n".join(lines)


def _single_email_context(snapshot):
    name = snapshot.get("workspace_name") or ""
    return {
        "is_digest": False,
        "headline": snapshot["copy"],
        "workspace_name": name,
        "intro": snapshot.get("intro") or _email_intro(snapshot.get("kind")),
        "button_text": snapshot.get("button_text") or _email_button(snapshot.get("kind")),
        "action_url": snapshot.get("url") or "",
        "preheader": f"{snapshot['copy']} in {name} on Plane".strip(),
    }


def _digest_email_context(workspace_name, items):
    count = len(items)
    noun = "alert" if count == 1 else "alerts"
    return {
        "is_digest": True,
        "headline": "Plane daily digest",
        "workspace_name": workspace_name,
        "items": items,
        "preheader": f"{count} unread {noun} from {workspace_name} on Plane",
    }


def _team_email(*, subject, plain, context, from_email, to, connection):
    html = render_to_string("emails/notifications/team-alert.html", context)
    message = EmailMultiAlternatives(
        subject=subject,
        body=plain,
        from_email=from_email,
        to=to,
        connection=connection,
    )
    message.attach_alternative(html, "text/html")
    return message


def _message(message):
    if message is None:
        return None
    if isinstance(message, Message):
        return message
    return Message.objects.select_related("room").filter(pk=message).first()


def _uuid(value):
    if value in (None, ""):
        return None
    if isinstance(value, UUID):
        return value
    try:
        return UUID(str(value))
    except (TypeError, ValueError):
        return None


def _redis():
    try:
        return redis_instance()
    except Exception:
        logger.warning("team delivery redis unavailable")
        return None
