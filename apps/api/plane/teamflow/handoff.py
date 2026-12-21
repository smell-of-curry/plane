# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Agent actions write only scoped, project-safe state. Never follow supplied links."""

from datetime import timedelta
from uuid import UUID

from django.utils import timezone
from rest_framework import serializers
from rest_framework.exceptions import ValidationError

from plane.db.models import Issue, IssueAssignee, IssueLink, IssueRelation, StateGroup
from plane.team.access import refresh
from plane.team.models import Update
from plane.teamqa.connectors import Unavailable, links_for, project_settings

from .access import active_members
from .brief import digest
from .graph import add_relations, lock_graph
from .models import Event, FlowStep, Handoff
from .templates import STAGES


class Question(serializers.Serializer):
    kind = serializers.ChoiceField(choices=["asset", "question", "decision"], default="question")
    step = serializers.ChoiceField(choices=list(STAGES), required=False)
    recipient_id = serializers.UUIDField(required=False, allow_null=True)
    text = serializers.CharField(max_length=1500)


class Report(serializers.Serializer):
    summary = serializers.CharField(required=False, max_length=2000, allow_blank=True)
    event_id = serializers.CharField(required=False, max_length=160)
    checkpoint = serializers.CharField(required=False, max_length=8000, allow_blank=True)
    questions = Question(many=True, max_length=6, required=False)
    blocked_by = serializers.ListField(child=serializers.UUIDField(), max_length=8, required=False)
    pr_url = serializers.CharField(required=False, max_length=512, allow_blank=True)
    pr_urls = serializers.ListField(child=serializers.CharField(max_length=512), max_length=8, required=False)
    changes_requested = serializers.BooleanField(required=False)
    target = serializers.ChoiceField(choices=["coding", "res-integration"], required=False)


def record(step, action, summary, actor_id, *, run=None, dedupe=None, publish=False):
    """One event for each transition. High-frequency progress stays on the item."""
    event = Event.objects.create(step=step, run=run, actor_id=actor_id, action=action, summary=summary, dedupe=dedupe)
    issue = step.issue
    if issue.project_id != step.module.project_id or issue.workspace_id != step.module.workspace_id:
        return event
    if publish:
        Update.objects.create(
            project=issue.project,
            author_id=actor_id,
            text=summary,
            kind="blocker" if action == "waiting" else "agent",
            item=issue,
        )
    refresh(issue.workspace_id, active_members(issue.project).values_list("member_id", flat=True))
    return event


def _recipient(step, question):
    from plane.team.models import Agent

    project, module = step.issue.project, step.module
    available = active_members(project).exclude(member_id=step.agent_id)
    if explicit := question.get("recipient_id"):
        candidate = available.select_related("member").filter(member_id=explicit).first()
        if not candidate:
            return None
        if candidate.member.is_bot:
            # Approval always belongs to a person. An asset coordinator can
            # route a request but cannot satisfy one with a generated answer.
            if question["kind"] == "decision":
                return None
            if not Agent.objects.filter(
                profile__workspace_id=project.workspace_id,
                profile__user_id=explicit,
                projects=project,
                paused=False,
            ).exists():
                return None
            # Bound automatic agent-to-agent delegation per card, across resumes.
            bots = available.filter(member__is_bot=True).values("member_id")
            if (
                step.handoffs.filter(recipient_id__in=bots, created_at__gte=timezone.now() - timedelta(days=1)).count()
                >= 2
            ):
                return None
        return explicit

    key = question.get("step") or ("assets" if question["kind"] == "asset" else None)
    humans = available.filter(member__is_bot=False)
    if key:
        cards = FlowStep.objects.filter(
            module=module,
            key=key,
            issue__project=project,
            issue__deleted_at__isnull=True,
            issue__archived_at__isnull=True,
            issue__is_draft=False,
            issue__issue_module__module=module,
            issue__issue_module__deleted_at__isnull=True,
        )
        assigned = IssueAssignee.objects.filter(issue_id__in=cards.values("issue_id"), project=project).values(
            "assignee_id"
        )
        current = list(humans.filter(member_id__in=assigned).values_list("member_id", flat=True)[:2])
        if len(current) == 1:
            return current[0]
    for candidate in (module.lead_id, project.project_lead_id):
        if candidate and humans.filter(member_id=candidate).exists():
            return candidate
    return None


def ask_questions(step, questions, *, blocking):
    from plane.team.agents import agent_for, ask

    if step.handoffs.filter(resolved_at__isnull=True).count() + len(questions) > 12:
        raise ValidationError("A lead needs to review outstanding questions.")
    issue = step.issue
    for question in questions:
        recipient = _recipient(step, question)
        if not recipient:
            raise ValidationError("No eligible recipient for this handoff.")
        kind, text = question["kind"], question["text"]
        sender = step.agent_id
        if kind == "asset" and active_members(issue.project).filter(member_id=recipient, member__is_bot=True).exists():
            coordinator = agent_for(issue.workspace_id, issue.project_id, "asset")
            if not coordinator or coordinator.pk != recipient:
                raise ValidationError("Only the assigned asset coordinator can route an asset request.")
            # One request and one blocker. Never use a second bot turn to
            # forward a private conversation or to decide who gets the file.
            sender = coordinator.pk
            recipient = _recipient(step, {"kind": "asset", "step": "assets"})
            if not recipient:
                raise ValidationError("Assign an artist or choose a project lead.")
            text += "\n\nThe engineering task receives the filename and version only. Your reply stays in this thread."
        # Repeating the same event after a network timeout must not create
        # another conversation or alert.
        # Promote the same outstanding question to a blocker only if the
        # worker explicitly asks again. Other optional input stays optional.
        round_number = step.handoffs.filter(recipient_id=recipient, kind=kind, resolved_at__isnull=False).count()
        dedupe = "flow:" + digest([step.issue_id, sender, recipient, kind, text, round_number])
        request_id = ask(
            str(issue.workspace_id),
            str(issue.project_id),
            str(sender),
            str(recipient),
            text,
            str(issue.id),
            kind=kind,
            key=dedupe,
        )
        if not request_id:
            raise ValidationError("The request could not be delivered.")
        handoff, created = Handoff.objects.get_or_create(
            step=step,
            request_id=UUID(str(request_id)),
            defaults={"kind": kind, "recipient_id": recipient, "blocking": blocking},
        )
        if blocking and not created and not handoff.blocking:
            handoff.blocking = True
            handoff.save(update_fields=["blocking"])


def request_clarification(step, reason):
    question = {
        "kind": "question",
        "step": "planning",
        "text": f"{step.module.name} · {step.issue.name} — {reason} Which result should I verify?",
    }
    key = digest([step.issue_id, "clarification", reason])
    if step.events.filter(dedupe=key).exists() or not _recipient(step, question):
        return
    ask_questions(step, [question], blocking=False)
    record(step, "clarification", reason, step.agent_id, dedupe=key)


def add_blockers(step, ids):
    if not ids:
        return
    issue = step.issue
    lock_graph(issue.workspace_id)
    targets = Issue.issue_objects.filter(id__in=ids, workspace_id=issue.workspace_id, project=issue.project).exclude(
        state__group=StateGroup.COMPLETED
    )
    if len(set(ids)) != len(targets) or issue.id in ids:
        raise ValidationError("Choose distinct unresolved work items in the same project.")
    edges = []
    for target in targets:
        existing = IssueRelation.objects.filter(issue=issue, related_issue=target).first()
        if existing:
            if existing.relation_type == "blocked_by":
                continue
            if existing.relation_type != "relates_to":
                raise ValidationError("A project lead must review the existing handoff.")
            # Replace the parallel edge atomically when final art is now required.
            # Preserve the original row and history via Plane soft deletion.
            IssueRelation.objects.filter(id=existing.id).delete()
        edges.append(
            IssueRelation(
                workspace_id=issue.workspace_id,
                project=issue.project,
                issue=issue,
                related_issue=target,
                relation_type="blocked_by",
                created_by_id=step.agent_id,
                updated_by_id=step.agent_id,
            )
        )
    add_relations(edges, ignore_conflicts=False)


def attach_prs(step, data, repositories):
    issue = step.issue
    urls = set(data.get("pr_urls", []))
    if data.get("pr_url"):
        urls.add(data["pr_url"])
    if not urls:
        raise ValidationError("A draft pull request is required.")
    config = project_settings(issue.project_id)
    if not config:
        raise ValidationError("Project repository policy is unavailable.")
    roles = set()
    for url in sorted(urls):
        try:
            verified = links_for(config, [url])
        except Unavailable as exc:
            raise ValidationError("Forgejo is unavailable.") from exc
        if len(verified) != 1:
            raise ValidationError("Use a plain PR URL on an approved project repository.")
        role, number = verified[0]
        repo = config["repositories"][role]
        if repo not in repositories:
            raise ValidationError("The repository is outside this module.")
        roles.add(role)
        link = IssueLink.objects.filter(issue=issue, project=issue.project, url=url.rstrip("/")).first()
        if not link:
            link = IssueLink(
                issue=issue,
                project=issue.project,
                workspace_id=issue.workspace_id,
                url=url.rstrip("/"),
                title=f"{repo} #{number}",
                created_by_id=step.agent_id,
                updated_by_id=step.agent_id,
            )
            link.save(disable_auto_set_user=True)
    if step.key == "res-integration" and "res" not in roles:
        raise ValidationError("Resource integration requires a resource pack PR.")
    from plane.teamqa.tasks import wake_review

    wake_review(step.module_id)


def notify_delivery(step, run, message):
    from plane.team.agents import agent_for
    from plane.team.delivery import notify

    issue = step.issue
    roles = ["manager"]
    if step.module.workflow_steps.filter(key__in=["assets", "modeling"]).exists():
        roles.append("asset")
    for role in roles:
        recipient = agent_for(str(issue.workspace_id), str(issue.project_id), role)
        if (
            recipient
            and recipient.id != step.agent_id
            and active_members(issue.project).filter(member=recipient).exists()
        ):
            notify(
                issue.workspace_id,
                issue.project_id,
                recipient.id,
                "review",
                message,
                issue.id,
                f"flow:{run.id}:delivery:{role}",
            )
