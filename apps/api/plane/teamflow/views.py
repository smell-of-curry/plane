# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

from django.db import transaction
from rest_framework.exceptions import NotFound, PermissionDenied, ValidationError
from rest_framework.response import Response

from plane.db.models import Issue
from plane.team.access import TeamView, refresh

from .access import active_members, can_control, project_member
from .brief import brief_data, update_brief
from .context import dependencies, has_owner, in_scope, pending_questions
from .engine import control
from .legacy import adopt, preview
from .models import Brief, FlowStep
from .tasks import wake_issue
from .templates import PLAN_KEYS, defaults_for


class TemplateView(TeamView):
    def get(self, request, slug, project_id):
        project, _ = project_member(slug, project_id, request.user)
        return Response(defaults_for(project))


class AdoptionView(TeamView):
    def get(self, request, slug, project_id, module_id):
        project, member = project_member(slug, project_id, request.user)
        return Response(preview(project, member, module_id))

    def post(self, request, slug, project_id, module_id):
        project, member = project_member(slug, project_id, request.user)
        adopt(project, member, module_id, request.data)
        return Response({"applied": True})


def _item(request, slug, project_id, issue_id, *, lock=False):
    project, membership = project_member(slug, project_id, request.user)
    query = Issue.issue_objects.select_related("project", "workspace", "state")
    if lock:
        query = query.select_for_update(of=("self",))
    issue = query.filter(id=issue_id, project=project, workspace_id=project.workspace_id).first()
    if not issue:
        raise NotFound("Work item unavailable.")
    return issue, membership


def _brief(issue):
    return Brief.objects.filter(issue=issue, project_id=issue.project_id, workspace_id=issue.workspace_id).first()


def _detail(issue, membership):
    brief = _brief(issue)
    step = (
        FlowStep.objects.select_related("module", "agent")
        .filter(issue=issue, module__project_id=issue.project_id, module__workspace_id=issue.workspace_id)
        .first()
    )
    data = {
        "brief": brief_data(brief),
        "versions": list(brief.revisions.values("version", "created_at", "actor__display_name")[:50]) if brief else [],
        "step": None,
        "plan": None,
        "can_edit": not membership.member.is_bot,
        "can_control": False,
    }
    if not step:
        return data
    step.issue = issue
    if not in_scope(step):
        return data
    data["can_control"] = can_control(issue.project, membership, step.module)
    cards = (
        FlowStep.objects.filter(
            module=step.module,
            issue__project_id=issue.project_id,
            issue__workspace_id=issue.workspace_id,
            issue__deleted_at__isnull=True,
            issue__archived_at__isnull=True,
            issue__is_draft=False,
            issue__issue_module__module=step.module,
            issue__issue_module__deleted_at__isnull=True,
        )
        .exclude(issue__state__group="triage")
        .select_related("issue")
        .order_by("issue__sequence_id")
    )
    plan = cards.filter(key__in=PLAN_KEYS).first() or cards.first()
    if plan and plan.issue_id != issue.id:
        data["plan"] = {
            "id": str(plan.issue_id),
            "name": plan.issue.name,
            "sequence_id": plan.issue.sequence_id,
            "brief": brief_data(_brief(plan.issue)),
        }
    blockers = dependencies(issue)[0] + pending_questions(step)
    if step.hold and (
        not blockers or step.hold not in ("Waiting for a requested answer.", "Waiting on prerequisites.")
    ):
        blockers.append(step.hold)
    history = list(step.events.values("created_at", "action", "summary", "actor_id", "run_id")[:20])
    data["step"] = {
        "module_id": str(step.module_id),
        "module_name": step.module.name,
        "key": step.key,
        "status": step.status,
        "blockers": blockers,
        "independent": step.independent,
        "role": step.role,
        "agent_id": str(step.agent_id) if step.agent_id else None,
        "agent": step.agent.display_name if step.agent else None,
        "assigned": has_owner(step),
        "summary": step.summary,
        "history": history,
        "repositories": step.module.application.repositories,
        "qa": step.module.application.qa,
    }
    return data


class IssueFlowView(TeamView):
    def get(self, request, slug, project_id, issue_id):
        issue, membership = _item(request, slug, project_id, issue_id)
        version = request.query_params.get("version")
        if version:
            brief = _brief(issue)
            if not version.isascii() or not version.isdecimal() or len(version) > 9 or not brief:
                raise NotFound("Revision unavailable.")
            revision = brief.revisions.filter(version=int(version)).first()
            if not revision:
                raise NotFound("Revision unavailable.")
            return Response({"brief": revision.snapshot})
        return Response(_detail(issue, membership))

    @transaction.atomic
    def patch(self, request, slug, project_id, issue_id):
        if request.user.is_bot:
            raise PermissionDenied("Agents can propose changes in the discussion.")
        issue, membership = _item(request, slug, project_id, issue_id, lock=True)
        update_brief(issue, request.user, request.data)
        wake_issue(issue.id)
        refresh(issue.workspace_id, active_members(issue.project).values_list("member_id", flat=True))
        return Response(_detail(issue, membership))

    @transaction.atomic
    def post(self, request, slug, project_id, issue_id):
        action = request.data.get("action")
        if action not in ("pause", "resume", "cancel", "takeover", "independent"):
            raise ValidationError({"detail": "Choose a workflow action."})
        issue, membership = _item(request, slug, project_id, issue_id, lock=True)
        control(issue.id, request.user, action)
        return Response(_detail(issue, membership))
