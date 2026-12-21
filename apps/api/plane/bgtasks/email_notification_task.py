# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

import logging
import re
from datetime import datetime
from smtplib import SMTPException

from bs4 import BeautifulSoup

# Third party imports
from celery import shared_task
from celery.exceptions import MaxRetriesExceededError, Retry
from django.conf import settings
from django.core.mail import EmailMultiAlternatives, get_connection
from django.db import transaction
from django.template.loader import render_to_string

# Django imports
from django.utils import timezone

# Module imports
from plane.utils.workspace_links import workspace_web_url
from plane.db.models import (
    EmailNotificationLog,
    Issue,
    ProjectMember,
    State,
    User,
    UserNotificationPreference,
    WorkspaceMember,
)
from plane.license.utils.instance_value import get_email_configuration
from plane.settings.redis import redis_instance
from plane.utils.email import generate_plain_text_from_html
from plane.teamflow.titles import title_for
from plane.utils.exception_logger import log_exception

logger = logging.getLogger("plane.worker")

# Transient SMTP / network failures only. Permanent skips stay processed.
_TRANSIENT_SEND_ERRORS = (SMTPException, OSError, TimeoutError, ConnectionError)


def remove_unwanted_characters(input_text):
    # Remove only control characters and potentially problematic characters for email subjects
    processed_text = re.sub(r"[\x00-\x1F\x7F-\x9F]", "", input_text)
    return processed_text


# acquire and delete redis lock
def acquire_lock(lock_id, expire_time=300):
    redis_client = redis_instance()
    """Attempt to acquire a lock with a specified expiration time."""
    return redis_client.set(lock_id, "true", nx=True, ex=expire_time)


def release_lock(lock_id):
    """Release a lock."""
    redis_client = redis_instance()
    redis_client.delete(lock_id)


def notification_origin():
    """Canonical app origin for email links. Ignore per-issue Redis request origins."""
    origin = (settings.WEB_URL or getattr(settings, "APP_BASE_URL", None) or "").rstrip("/")
    return origin or None


def unclaim_email_logs(email_notification_ids):
    """Return unsent claimed rows to the stack queue after a transient failure."""
    if not email_notification_ids:
        return
    EmailNotificationLog.objects.filter(pk__in=email_notification_ids, sent_at__isnull=True).update(processed_at=None)


def activity_allowed(preference, activity):
    """Mirror notification_task preference gates at send time."""
    if preference is None:
        return True
    field = (activity or {}).get("field")
    if field == "state":
        if preference.state_change:
            return True
        new_identifier = (activity or {}).get("new_identifier")
        return bool(
            preference.issue_completed
            and new_identifier
            and State.objects.filter(pk=new_identifier, group="completed").exists()
        )
    if field == "comment":
        return preference.comment
    if field == "mention":
        return preference.mention
    return preference.property_change


def receiver_can_read_issue(receiver, issue):
    """Current project/workspace membership, same gate notification_task uses to enqueue."""
    if receiver is None or not receiver.is_active:
        return False
    if not ProjectMember.objects.filter(project_id=issue.project_id, member_id=receiver.id, is_active=True).exists():
        return False
    return WorkspaceMember.objects.filter(
        workspace_id=issue.workspace_id, member_id=receiver.id, is_active=True
    ).exists()


def payload_from_logs(logs):
    payload = {}
    for log in logs:
        payload.setdefault(str(log.triggered_by_id), []).append(log.data)
    return payload


@shared_task
def stack_email_notification():
    # Claim unprocessed, unsent rows so overlapping beat runs cannot dispatch the
    # same batch twice. Historical rows already marked processed stay untouched.
    with transaction.atomic():
        pending = list(
            EmailNotificationLog.objects.select_for_update(skip_locked=True)
            .filter(processed_at__isnull=True, sent_at__isnull=True)
            .order_by("receiver")
            .values()
        )
        if not pending:
            return
        claimed_ids = [notification.get("id") for notification in pending]
        EmailNotificationLog.objects.filter(pk__in=claimed_ids, processed_at__isnull=True, sent_at__isnull=True).update(
            processed_at=timezone.now()
        )

    receivers = list(set([str(notification.get("receiver_id")) for notification in pending]))
    emails_to_send = []
    for receiver_id in receivers:
        receiver_notifications = [
            notification for notification in pending if str(notification.get("receiver_id")) == receiver_id
        ]
        payload = {}
        email_notification_ids = {}
        for receiver_notification in receiver_notifications:
            issue_id = receiver_notification.get("entity_identifier")
            payload.setdefault(issue_id, {}).setdefault(str(receiver_notification.get("triggered_by_id")), []).append(
                receiver_notification.get("data")
            )
            email_notification_ids.setdefault(issue_id, []).append(receiver_notification.get("id"))

        for issue_id, notification_data in payload.items():
            emails_to_send.append((issue_id, notification_data, receiver_id, email_notification_ids[issue_id]))

    dispatched_ids = []
    try:
        for issue_id, notification_data, receiver_id, ids in emails_to_send:
            send_email_notification.delay(
                issue_id=issue_id,
                notification_data=notification_data,
                receiver_id=receiver_id,
                email_notification_ids=ids,
            )
            dispatched_ids.extend(ids)
    except Exception as e:
        log_exception(e)
        undispatched = [log_id for log_id in claimed_ids if log_id not in dispatched_ids]
        unclaim_email_logs(undispatched)
        raise


def create_payload(notification_data):
    # return format {"actor_id":  { "key": { "old_value": [], "new_value": [] } }}
    data = {}
    for actor_id, changes in notification_data.items():
        for change in changes:
            issue_activity = change.get("issue_activity") if change else None
            if issue_activity:  # Ensure issue_activity is not None
                field = issue_activity.get("field")
                old_value = str(issue_activity.get("old_value"))
                new_value = str(issue_activity.get("new_value"))

                # Append old_value if it's not empty and not already in the list
                if old_value:
                    (
                        data.setdefault(actor_id, {})
                        .setdefault(field, {})
                        .setdefault("old_value", [])
                        .append(old_value)
                        if old_value not in data.setdefault(actor_id, {}).setdefault(field, {}).get("old_value", [])
                        else None
                    )

                # Append new_value if it's not empty and not already in the list
                if new_value:
                    (
                        data.setdefault(actor_id, {})
                        .setdefault(field, {})
                        .setdefault("new_value", [])
                        .append(new_value)
                        if new_value not in data.setdefault(actor_id, {}).setdefault(field, {}).get("new_value", [])
                        else None
                    )

                activity_time = issue_activity.get("activity_time")
                if activity_time and "activity_time" not in data.get(actor_id, {}):
                    data[actor_id]["activity_time"] = str(
                        datetime.fromisoformat(str(activity_time).rstrip("Z")).strftime("%Y-%m-%d %H:%M:%S")
                    )

    return data


def process_mention(mention_component):
    soup = BeautifulSoup(mention_component, "html.parser")
    mentions = soup.find_all("mention-component")
    for mention in mentions:
        user_id = mention["entity_identifier"]
        user = User.objects.get(pk=user_id)
        user_name = user.display_name
        highlighted_name = f"@{user_name}"
        mention.replace_with(highlighted_name)
    return str(soup)


def process_html_content(content):
    if content is None:
        return None
    processed_content_list = []
    for html_content in content:
        processed_content = process_mention(html_content)
        processed_content_list.append(processed_content)
    return processed_content_list


def _retry_or_unclaim(task, email_notification_ids, exc, unclaim=True):
    try:
        raise task.retry(exc=exc)
    except MaxRetriesExceededError:
        if unclaim:
            unclaim_email_logs(email_notification_ids)
        log_exception(exc)
        return
    except Retry:
        raise


@shared_task(bind=True, max_retries=5, default_retry_delay=60)
def send_email_notification(self, issue_id, notification_data, receiver_id, email_notification_ids):
    # Convert UUIDs to a sorted, concatenated string
    sorted_ids = sorted(email_notification_ids, key=lambda value: str(value))
    ids_str = "_".join(str(id) for id in sorted_ids)
    lock_id = f"send_email_notif_{issue_id}_{receiver_id}_{ids_str}"
    lock_acquired = False

    try:
        if not acquire_lock(lock_id=lock_id):
            logger.info("Duplicate email received skipping")
            # Another worker holds the lock. Retry, but do not unclaim: the holder
            # may still succeed and set sent_at.
            _retry_or_unclaim(self, email_notification_ids, RuntimeError("send lock held"), unclaim=False)
            return

        lock_acquired = True

        logs = list(
            EmailNotificationLog.objects.filter(
                pk__in=email_notification_ids,
                receiver_id=receiver_id,
                entity_identifier=issue_id,
                sent_at__isnull=True,
            )
        )
        if not logs:
            return

        origin = notification_origin()
        if not origin:
            unclaim_email_logs([log.id for log in logs])
            logger.info("WEB_URL unset; email notification left queued")
            return

        receiver = User.objects.filter(pk=receiver_id).first()
        issue = Issue.objects.filter(pk=issue_id).select_related("project", "project__workspace").first()
        if issue is None or not receiver_can_read_issue(receiver, issue):
            return

        preference = UserNotificationPreference.objects.filter(user_id=receiver_id).first()
        allowed_logs = [log for log in logs if activity_allowed(preference, (log.data or {}).get("issue_activity"))]
        if not allowed_logs:
            return

        data = create_payload(notification_data=payload_from_logs(allowed_logs) or notification_data)

        (
            EMAIL_HOST,
            EMAIL_HOST_USER,
            EMAIL_HOST_PASSWORD,
            EMAIL_PORT,
            EMAIL_USE_TLS,
            EMAIL_USE_SSL,
            EMAIL_FROM,
        ) = get_email_configuration()

        template_data = []
        comments = []
        actors_involved = []
        display_name = title_for(issue, receiver_id)
        for actor_id, changes in data.items():
            actor = User.objects.filter(pk=actor_id).select_related("avatar_asset").first()
            if actor is None:
                continue
            avatar_path = actor.avatar_asset.asset_url if actor.avatar_asset else None
            actor_avatar_url = f"{origin}{avatar_path}" if avatar_path else ""
            comment = changes.pop("comment", False)
            mention = changes.pop("mention", False)
            actors_involved.append(actor_id)
            if comment:
                comments.append(
                    {
                        "actor_comments": comment,
                        "actor_detail": {
                            "avatar_url": actor_avatar_url,
                            "first_name": actor.first_name,
                            "last_name": actor.last_name,
                        },
                    }
                )
            if mention:
                mention["new_value"] = process_html_content(mention.get("new_value"))
                mention["old_value"] = process_html_content(mention.get("old_value"))
                comments.append(
                    {
                        "actor_comments": mention,
                        "actor_detail": {
                            "avatar_url": actor_avatar_url,
                            "first_name": actor.first_name,
                            "last_name": actor.last_name,
                        },
                    }
                )
            activity_time = changes.pop("activity_time", None)
            formatted_time = ""
            if activity_time:
                formatted_time = datetime.strptime(activity_time, "%Y-%m-%d %H:%M:%S").strftime("%H:%M %p")

            if changes:
                template_data.append(
                    {
                        "actor_detail": {
                            "avatar_url": actor_avatar_url,
                            "first_name": actor.first_name,
                            "last_name": actor.last_name,
                        },
                        "changes": changes,
                        "issue_details": {
                            "name": display_name,
                            "identifier": f"{issue.project.identifier}-{issue.sequence_id}",
                        },
                        "activity_time": str(formatted_time),
                    }
                )

        if not template_data and not comments:
            return

        summary = "Updates were made to the issue by"
        subject = f"{issue.project.identifier}-{issue.sequence_id} {remove_unwanted_characters(display_name)}"
        issue_url = workspace_web_url(
            origin, issue.project.workspace.slug, f"/projects/{issue.project.id}/issues/{issue.id}"
        )
        context = {
            "data": template_data,
            "summary": summary,
            "actors_involved": len(set(actors_involved)),
            "issue": {
                "issue_identifier": f"{str(issue.project.identifier)}-{str(issue.sequence_id)}",
                "name": display_name,
                "issue_url": issue_url,
            },
            "receiver": {"email": receiver.email},
            "issue_url": issue_url,
            "project_url": workspace_web_url(
                origin, issue.project.workspace.slug, f"/projects/{issue.project.id}/issues/"
            ),
            "workspace": str(issue.project.workspace.slug),
            "project": str(issue.project.name),
            "user_preference": workspace_web_url(
                origin, issue.project.workspace.slug, "/settings/account/notifications/"
            ),
            "comments": comments,
            "entity_type": "issue",
        }
        html_content = render_to_string("emails/notifications/issue-updates.html", context)
        text_content = generate_plain_text_from_html(html_content)

        allowed_ids = [log.id for log in allowed_logs]
        try:
            connection = get_connection(
                host=EMAIL_HOST,
                port=int(EMAIL_PORT),
                username=EMAIL_HOST_USER,
                password=EMAIL_HOST_PASSWORD,
                use_tls=EMAIL_USE_TLS == "1",
                use_ssl=EMAIL_USE_SSL == "1",
            )

            msg = EmailMultiAlternatives(
                subject=subject,
                body=text_content,
                from_email=EMAIL_FROM,
                to=[receiver.email],
                connection=connection,
            )
            msg.attach_alternative(html_content, "text/html")
            msg.send()
            logger.info("Email Sent Successfully")

            EmailNotificationLog.objects.filter(pk__in=allowed_ids, sent_at__isnull=True).update(
                sent_at=timezone.now(), processed_at=timezone.now()
            )
            skipped_ids = [log.id for log in logs if log.id not in set(allowed_ids)]
            if skipped_ids:
                EmailNotificationLog.objects.filter(pk__in=skipped_ids, sent_at__isnull=True).update(
                    processed_at=timezone.now()
                )
            return
        except _TRANSIENT_SEND_ERRORS as e:
            log_exception(e)
            if lock_acquired:
                release_lock(lock_id=lock_id)
                lock_acquired = False
            _retry_or_unclaim(self, allowed_ids, e)
            return
    except Retry:
        raise
    except (Issue.DoesNotExist, User.DoesNotExist):
        return
    except Exception as e:
        log_exception(e)
        if lock_acquired:
            release_lock(lock_id=lock_id)
            lock_acquired = False
        _retry_or_unclaim(self, email_notification_ids, e)
        return
    finally:
        if lock_acquired:
            release_lock(lock_id=lock_id)
