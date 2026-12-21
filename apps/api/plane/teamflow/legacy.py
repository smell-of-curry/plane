# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Review one existing module. Nothing enrolls by title, assignment or schedule."""

from collections import defaultdict

from django.core import signing
from django.db import transaction
from django.db.models import Q
from rest_framework import serializers
from rest_framework.exceptions import NotFound, PermissionDenied, ValidationError

from plane.bgtasks.issue_activities_task import track_assignees
from plane.db.models import (
    FileAsset,
    Issue,
    IssueAssignee,
    IssueLink,
    IssueRelation,
    Module,
    ModuleIssue,
    StateGroup,
)
from plane.db.models.module import ModuleStatus
from plane.team.access import refresh

from .access import active_members, can_control
from .brief import RevisionConflict, brief_data, digest
from .engine import _native_activity
from .graph import add_relations, dependencies_for, lock_graph, validate_edges
from .models import Application, Brief, Event, FlowStep
from .tasks import wake_module
from .templates import PLAN_KEYS, ROLES, STAGES, TEMPLATES, _config, default_edges, defaults_for, relations_for

STAGE_NAMES = {name.casefold(): key for key, (name, _) in STAGES.items()}
SIGNING_SALT = "teamflow.legacy.preview"


def stage_key(name):
    return STAGE_NAMES.get(name.strip().casefold())


def match_template(cards):
    keys = [stage_key(card.name) for card in cards]
    for key, (_, expected) in TEMPLATES.items():
        if expected and len(keys) == len(expected) and set(keys) == set(expected):
            return key
    return None


def module_for(project, member, module_id, *, lock=False):
    modules = Module.objects.filter(
        pk=module_id, project=project, workspace_id=project.workspace_id, archived_at__isnull=True
    )
    if lock:
        modules = modules.select_for_update()
    module = modules.first()
    if not module:
        raise NotFound("Module unavailable.")
    if not can_control(project, member, module):
        raise PermissionDenied("A module lead or administrator must review this change.")
    return module


def _inspect(project, module, *, lock=False):
    links = ModuleIssue.objects.filter(module=module, project=project, workspace_id=project.workspace_id)
    cards = (
        Issue.issue_objects.filter(id__in=links.values("issue_id"), project=project, workspace_id=project.workspace_id)
        .select_related("state")
        .order_by("id")
    )
    if lock:
        cards = cards.select_for_update(of=("self",))
    cards = list(cards)
    template = match_template(cards)
    if not template:
        return {"available": False, "reason": "This module has no exact template match."}, {}
    reasons = []
    if module.status in (ModuleStatus.CANCELLED, ModuleStatus.COMPLETED):
        reasons.append("Closed modules cannot start automatic work.")
    if (
        str(module.id) == _config("TEAM_FLOW_SOURCE_MODULES", project.id, None)
        or module.name.strip().casefold() == "template module"
    ):
        reasons.append("This is a source template. Keep it unchanged.")
    if len(cards) != links.count():
        reasons.append("The module includes an unavailable work item.")
    ids = [card.id for card in cards]
    if (
        ModuleIssue.objects.filter(issue_id__in=ids, module__deleted_at__isnull=True, module__archived_at__isnull=True)
        .exclude(module=module)
        .exists()
    ):
        reasons.append("A step belongs to another module too.")
    if FlowStep.objects.filter(issue_id__in=ids).exists():
        reasons.append("One of these steps already belongs to a workflow.")
    if any(not card.state_id or card.state.project_id != project.id or card.state.deleted_at for card in cards):
        raise RevisionConflict("A stage needs a state in this project.")

    by_key = {stage_key(card.name): card for card in cards}
    keys = TEMPLATES[template][1]
    specifications = default_edges(keys)
    proposed = relations_for(specifications, by_key, project, None)
    rows = list(
        IssueRelation.objects.filter(
            Q(issue_id__in=ids) | Q(related_issue_id__in=ids), workspace_id=project.workspace_id
        )
        .order_by("id")
        .values_list("issue_id", "related_issue_id", "relation_type")
    )
    existing = {(left, right): kind for left, right, kind in rows}
    additions = []
    for edge in proposed:
        left, right, kind = edge.issue_id, edge.related_issue_id, edge.relation_type
        if existing.get((left, right)) == kind or (kind == "relates_to" and existing.get((right, left)) == kind):
            continue
        if (left, right) in existing or (right, left) in existing:
            reasons.append("A suggested link conflicts with an existing relationship.")
            break
        additions.append(edge)
    try:
        validate_edges(
            dependencies_for(project.workspace_id),
            [(edge.issue_id, edge.related_issue_id) for edge in additions if edge.relation_type == "blocked_by"],
        )
    except ValidationError:
        reasons.append("A suggested relationship would create a cycle.")

    plan = next(by_key[key] for key in PLAN_KEYS if key in by_key)
    brief = brief_data(
        Brief.objects.filter(issue=plan, workspace_id=project.workspace_id, project_id=project.id).first()
    )
    configured = defaults_for(project)
    defaults = {stage["key"]: stage for stage in configured["stages"]}
    owners = defaultdict(list)
    for issue_id, user_id in (
        IssueAssignee.objects.filter(issue_id__in=ids).order_by("id").values_list("issue_id", "assignee_id")
    ):
        owners[issue_id].append(str(user_id))
    current_names = {
        str(person): name for person, name in active_members(project).values_list("member_id", "member__display_name")
    }
    attachments = list(
        FileAsset.objects.filter(
            issue_id__in=ids,
            project=project,
            workspace_id=project.workspace_id,
            entity_type=FileAsset.EntityTypeContext.ISSUE_ATTACHMENT,
            is_deleted=False,
            is_archived=False,
            is_uploaded=True,
        )
        .order_by("id")
        .values_list("issue_id", "id")
    )
    external = list(
        IssueLink.objects.filter(issue_id__in=ids, project=project, workspace_id=project.workspace_id)
        .order_by("id")
        .values_list("issue_id", "id", "updated_at")
    )
    reviewed = []
    for key in keys:
        card = by_key[key]
        owner_ids = owners[card.id]
        candidate_id = defaults[key]["owner_id"]
        can_assign = (
            candidate_id and card.state.group == StateGroup.UNSTARTED and (not owner_ids or owner_ids == [candidate_id])
        )
        reviewed.append(
            {
                "key": key,
                "id": str(card.id),
                "name": card.name,
                "sequence_id": card.sequence_id,
                "state": card.state.name,
                "owners": [current_names.get(user_id) or "Inactive project member" for user_id in owner_ids],
                "candidate_id": candidate_id if can_assign else None,
                "candidate": defaults[key]["owner"] if can_assign else None,
                "files": sum(1 for issue_id, _ in attachments if issue_id == card.id),
                "links": sum(1 for issue_id, *_ in external if issue_id == card.id),
            }
        )
    by_id = {card.id: card.name for card in cards}
    result = {
        "available": True,
        "status": module.status,
        "template": TEMPLATES[template][0],
        "issues": reviewed,
        "brief": brief,
        "ready": bool(brief["outcome"].strip() and brief["acceptance"].strip()),
        "reasons": reasons,
        "repositories": list(configured["repositories"].values()),
        "links": [
            {"from": by_id[edge.issue_id], "to": by_id[edge.related_issue_id], "kind": edge.relation_type}
            for edge in additions
        ],
    }
    revision = digest(
        [
            result,
            module.updated_at,
            module.lead_id,
            rows,
            attachments,
            external,
            [[card.id, card.updated_at, card.state_id, owners[card.id]] for card in cards],
        ]
    )
    return result, {
        "revision": revision,
        "template": template,
        "cards": by_key,
        "links": additions,
        "owners": owners,
        "qa": configured["qa"],
        "steps": specifications,
    }


def preview(project, member, module_id):
    module = module_for(project, member, module_id)
    if Application.objects.filter(module=module).exists():
        return {"available": False, "registered": True}
    data, state = _inspect(project, module)
    if data["available"] and not data["reasons"]:
        data["review"] = signing.dumps([str(member.member_id), str(module.id), state["revision"]], salt=SIGNING_SALT)
    return data


class AdoptionInput(serializers.Serializer):
    review = serializers.CharField(max_length=512)
    request_id = serializers.UUIDField()
    agents = serializers.ListField(child=serializers.ChoiceField(choices=list(ROLES)), max_length=3)
    repositories = serializers.ListField(child=serializers.CharField(max_length=128), max_length=20)
    confirm = serializers.BooleanField()


@transaction.atomic
def adopt(project, member, module_id, payload):
    form = AdoptionInput(data=payload)
    form.is_valid(raise_exception=True)
    values = form.validated_data
    module = module_for(project, member, module_id, lock=True)
    actor = member.member
    prior = Application.objects.filter(project=project, request_id=values["request_id"]).first()
    if (
        prior
        and prior.module_id == module.id
        and prior.creator_id == actor.id
        and prior.payload_hash == digest(payload)
    ):
        return
    if prior or Application.objects.filter(module=module).exists():
        raise RevisionConflict("The module has already been reviewed.")
    try:
        reviewed = signing.loads(values["review"], salt=SIGNING_SALT, max_age=900)
    except signing.BadSignature as exc:
        raise RevisionConflict("Review this module again before applying changes.") from exc
    lock_graph(project.workspace_id)
    data, state = _inspect(project, module, lock=True)
    if (
        not data["available"]
        or data["reasons"]
        or not values["confirm"]
        or reviewed != [str(member.member_id), str(module.id), state["revision"]]
    ):
        raise RevisionConflict("The module changed. Review it again before continuing.")
    agents = set(values["agents"])
    candidates = {row["key"]: row["candidate_id"] for row in data["issues"] if row["candidate_id"]}
    if not agents.issubset(candidates) or not set(values["repositories"]).issubset(data["repositories"]):
        raise RevisionConflict("Review current assignments and repository permissions.")
    if agents and (not values["repositories"] or not data["ready"]):
        raise ValidationError({"detail": "Complete the plan and choose the allowed repositories first."})
    for edge in state["links"]:
        edge.created_by = edge.updated_by = actor
    add_relations(state["links"], ignore_conflicts=False)
    if not agents:
        # A lead may organize the existing links without enrolling any work
        # in either engineering or QA. A later preview can opt in.
        if not state["links"]:
            raise ValidationError({"detail": "No changes selected."})
        refresh(project.workspace_id, active_members(project).values_list("member_id", flat=True))
        return
    Application.objects.create(
        module=module,
        project=project,
        request_id=values["request_id"],
        payload_hash=digest(payload),
        creator=actor,
        template=state["template"],
        qa=state["qa"],
        repositories=values["repositories"],
    )
    for spec in state["steps"]:
        key = spec["key"]
        card = state["cards"][key]
        agent_id = candidates[key] if key in agents else None
        step = FlowStep.objects.create(
            module=module,
            issue=card,
            key=key,
            independent=spec["independent"],
            agent_id=agent_id,
            role=ROLES[key] if agent_id else "",
        )
        if agent_id and not state["owners"][card.id]:
            assignment = IssueAssignee(
                project=project, issue=card, assignee_id=agent_id, created_by=actor, updated_by=actor
            )
            assignment.save(disable_auto_set_user=True)
            _native_activity(card, actor.id, {"assignee_ids": []}, {"assignee_ids": [agent_id]}, track_assignees)
        Event.objects.create(
            step=step,
            actor_id=actor.id,
            action="adopted",
            summary="Enabled automatic checks after review." if agent_id else "Kept manual ownership after review.",
        )
    wake_module(module.id)
    refresh(project.workspace_id, active_members(project).values_list("member_id", flat=True))
