# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Route prepared QA questions to one currently authorized human lead."""

from django.conf import settings
from django.utils import timezone

from plane.db.models import IssueAssignee
from plane.db.models.module import ModuleStatus
from plane.team.access import refresh
from plane.team.agents import agent_for, ask, nonce
from plane.team.models import Alert, Request
from plane.utils.workspace_links import workspace_web_url

from .access import feature, module_links, permissions
from .connectors import clean, digest
from .models import Record

ASKED = "Asked project lead"


def _candidate_ids(review):
    links = list(
        module_links(review.issue)
        .filter(module__status=ModuleStatus.IN_PROGRESS, module__archived_at=None)
        .values_list("module_id", "module__lead_id")[:2]
    )
    if len(links) == 1:
        module_id, lead_id = links[0]
        yield lead_id
        yield from IssueAssignee.objects.filter(
            workspace_id=review.workspace_id,
            project_id=review.project_id,
            issue__workspace_id=review.workspace_id,
            issue__project_id=review.project_id,
            issue__issue_module__module_id=module_id,
            issue__issue_module__deleted_at=None,
            issue__name__iexact="Planning",
            issue__archived_at=None,
            issue__deleted_at=None,
            issue__is_draft=False,
        ).order_by("created_at", "id").values_list("assignee_id", flat=True)
    yield review.issue.created_by_id
    yield review.project.project_lead_id


def ask_lead(review, build, active):
    # coordinate holds both review and build locks. A role change must not cause a second DM.
    question_digest = digest(build.questions)
    if build.records.filter(action=ASKED, details__question_digest=question_digest).exists():
        return True
    agent = agent_for(str(review.workspace_id), str(review.project_id), "qa")
    if not agent or not agent.is_bot or not build.prepared_at:
        return False
    if not build.records.filter(action="prepared", actor=agent).exists():
        return False
    target = None
    for user_id in dict.fromkeys(_candidate_ids(review)):
        user = active.get(user_id)
        if user and not user.is_bot and permissions(review.issue, user).manage:
            target = user
            break
    if not target:
        return False
    key = f"qa-lead:{build.pk}:{question_digest}"
    label = f"{review.project.identifier}-{review.issue.sequence_id}"
    url = workspace_web_url(settings.WEB_URL, review.workspace.slug, f"/browse/{label}/#qa")
    text = (
        f"I need your help before testing {clean(feature(review.issue), 100)} ({label}).\n\n"
        f"{clean(build.questions, 1000)}\n\n"
        "If the preview is ready, use Review and answer to confirm the rules and open testing. "
        f"If something is blocking it, reply here and keep testing on hold.\n{url}"
    )
    request_id = ask(
        str(review.workspace_id), str(review.project_id), str(agent.pk), str(target.pk),
        text, str(review.issue_id), key=key,
    )
    if not request_id:
        return False
    Record.objects.create(
        build=build, action=ASKED, actor=agent,
        details={"request_id": str(request_id), "question_digest": question_digest},
    )
    return True


def close_request(build, answer):
    """Resolve only the recorded request for this exact build. Never replace a human's private reply."""
    if not build.questions:
        return
    question_digest = digest(build.questions)
    record = build.records.filter(action=ASKED, details__question_digest=question_digest).first()
    if not record or not record.actor_id or not record.details.get("request_id"):
        return
    review = build.review
    request = Request.objects.select_for_update(of=("self",)).filter(
        pk=record.details["request_id"],
        issue_id=review.issue_id,
        kind="question",
        message__room__workspace_id=review.workspace_id,
        message__room__project_id=review.project_id,
        message__room__purpose="work",
        message__author_id=record.actor_id,
        message__client_id=nonce(f"qa-lead:{build.pk}:{question_digest}"),
        resolved_at=None,
    ).first()
    if request:
        request.answer = answer
        request.resolved_at = timezone.now()
        request.save(update_fields=["answer", "resolved_at"])
        Alert.objects.filter(
            message_id=request.message_id, recipient_id=request.recipient_id, read_at=None
        ).update(read_at=request.resolved_at)
        refresh(review.workspace_id, [request.recipient_id, record.actor_id])
