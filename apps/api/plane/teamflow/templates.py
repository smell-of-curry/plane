# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Create ordinary Plane cards and relationships in the module transaction."""

import json
import os
from functools import partial
from html import escape
from uuid import UUID

from django.db import transaction
from django.utils import timezone
from rest_framework import serializers
from rest_framework.exceptions import PermissionDenied, ValidationError

from plane.app.serializers import IssueCreateSerializer
from plane.bgtasks.issue_activities_task import issue_activity
from plane.bgtasks.webhook_task import model_activity
from plane.db.models import (
    Issue,
    IssueRelation,
    ModuleIssue,
    Project,
    State,
    StateGroup,
)
from plane.utils.host import base_host

from .access import active_members
from .brief import BRIEF_FIELDS, RevisionConflict, digest, update_brief
from .graph import add_relations, validate_edges
from .models import Application, Brief, FlowStep

STAGES = {
    "planning": ("Planning", "Describe what should happen, who it affects and how to verify it."),
    "investigation": ("Investigation", "Reproduce the failure. Record the setup, actual behavior and expected result."),
    "modeling": ("Modeling", "Attach the proposed model and references. Check scale and origin in the target scene."),
    "assets": ("Assets", "Attach versioned assets, usage notes and a preview. Confirm the files match the brief."),
    "coding": ("Coding", "Follow the approved plan. Link the draft change and evidence for the acceptance checks."),
    "res-integration": (
        "RES Integration",
        "Integrate approved files on a topic branch. Link a resource pack PR and verify the exact candidate in game.",
    ),
    "review": ("Review", "Review the linked changes independently. Verify a matching build and record QA evidence."),
}

# The app offers defaults as a preview. Users can adjust every step before
# creating the module. A missing stage never implies a hidden dependency.
TEMPLATES = {
    "feature": ("Feature update", ["planning", "assets", "coding", "review"]),
    "gameplay": ("Gameplay mechanic", ["planning", "coding", "review"]),
    "cosmetic": ("Cosmetic update", ["planning", "modeling", "assets", "res-integration", "review"]),
    "bug": ("Bug fix", ["investigation", "coding", "review"]),
    "custom": ("Custom", []),
}
ROLES = {"coding": "engineer", "res-integration": "engineer", "review": "reviewer"}
PLAN_KEYS = ("planning", "investigation")
DEFAULT_QA = "Test each acceptance check on the exact build. Separate automated results from hands-on checks."


def _config(name, project_id, fallback):
    try:
        config = json.loads(os.environ.get(name, "{}"))
    except ValueError:
        return fallback
    return config.get(str(project_id), fallback) if isinstance(config, dict) else fallback


def project_repositories(project_id):
    from plane.teamqa.connectors import project_settings

    return project_settings(project_id).get("repositories", {})


def _source(project):
    source = _config("TEAM_FLOW_SOURCE_MODULES", project.id, None)
    try:
        source_id = UUID(str(source))
    except ValueError:
        return {}
    rows = Issue.issue_objects.filter(
        project=project,
        workspace_id=project.workspace_id,
        issue_module__module_id=source_id,
        issue_module__module__project=project,
        issue_module__module__deleted_at__isnull=True,
        issue_module__module__archived_at__isnull=True,
        issue_module__deleted_at__isnull=True,
    ).values("name", "description_stripped", "sequence_id", "id")
    result = {}
    for row in rows:
        # A duplicated source stage is ambiguous. Leave its safe defaults intact.
        result[row["name"]] = None if row["name"] in result else row
    return result


def defaults_for(project):
    from plane.team.agents import agent_for

    source = _source(project)
    source_plan = source.get("Planning")
    reusable = {}
    if source_plan:
        reusable = (
            Brief.objects.filter(issue_id=source_plan["id"], project_id=project.id, workspace_id=project.workspace_id)
            .values("acceptance", "requirements", "sources")
            .first()
            or {}
        )
    agents = {}
    for role in set(ROLES.values()):
        agent = agent_for(str(project.workspace_id), str(project.id), role)
        if agent and agent.is_bot and active_members(project).filter(member=agent).exists():
            agents[role] = agent
    stages = []
    for key, (name, description) in STAGES.items():
        role = ROLES.get(key)
        person = agents.get(role)
        existing = source.get(name)
        if existing and not existing["description_stripped"]:
            existing = None
        stages.append(
            {
                "key": key,
                "name": name,
                "description": existing["description_stripped"][:4000] if existing else description,
                "source": f"{project.identifier}-{existing['sequence_id']}" if existing else None,
                "owner_id": str(person.id) if person else None,
                "owner": person.display_name if person else None,
                "role": role,
            }
        )
    return {
        "stages": stages,
        "owners": [
            {"id": str(person_id), "name": name or "Project member"}
            for person_id, name in active_members(project)
            .filter(member__is_bot=False)
            .order_by("member__display_name")
            .values_list("member_id", "member__display_name")
        ],
        "templates": [
            {
                "key": key,
                "name": name,
                "steps": default_edges(keys),
                "brief": reusable if key == "feature" else {},
            }
            for key, (name, keys) in TEMPLATES.items()
        ],
        "repositories": project_repositories(project.id),
        "qa": DEFAULT_QA,
    }


def default_edges(keys):
    steps = []
    previous = []
    for key in keys:
        blocked_by = previous[-1:]
        relates_to = []
        if key == "coding" and "assets" in previous:
            blocked_by = [candidate for candidate in previous if candidate in PLAN_KEYS]
            relates_to = ["assets"]
        if key == "review" and "assets" in previous and "coding" in previous:
            blocked_by = ["assets", "coding"]
        steps.append(
            {
                "key": key,
                "blocked_by": blocked_by,
                "relates_to": relates_to,
                "independent": not (blocked_by or relates_to),
            }
        )
        previous.append(key)
    return steps


class StepInput(serializers.Serializer):
    key = serializers.ChoiceField(choices=list(STAGES))
    name = serializers.CharField(required=False, max_length=255)
    description = serializers.CharField(required=False, max_length=4000)
    owner_id = serializers.UUIDField(required=False, allow_null=True)
    independent = serializers.BooleanField(required=False)
    blocked_by = serializers.ListField(
        child=serializers.ChoiceField(choices=list(STAGES)), required=False, max_length=7
    )
    relates_to = serializers.ListField(
        child=serializers.ChoiceField(choices=list(STAGES)), required=False, max_length=7
    )


class FlowInput(serializers.Serializer):
    request_id = serializers.UUIDField()
    template = serializers.ChoiceField(choices=list(TEMPLATES))
    steps = StepInput(many=True, required=False, min_length=1, max_length=len(STAGES))
    outcome = serializers.CharField(max_length=2000, allow_blank=True, required=False)
    requirements = serializers.CharField(max_length=8000, allow_blank=True, required=False)
    acceptance = serializers.CharField(max_length=4000, allow_blank=True, required=False)
    sources = serializers.CharField(max_length=2000, allow_blank=True, required=False)
    qa = serializers.CharField(max_length=2000, required=False, allow_blank=True)
    repositories = serializers.ListField(child=serializers.CharField(max_length=128), max_length=20, required=False)

    def validate(self, values):
        keys = TEMPLATES[values["template"]][1]
        raw = values.get("steps", [{"key": key} for key in keys])
        stage_keys = [row["key"] for row in raw]
        if not stage_keys or len(set(stage_keys)) != len(stage_keys):
            raise ValidationError({"detail": "Choose distinct template steps."})
        if set(PLAN_KEYS).issubset(stage_keys):
            raise ValidationError({"detail": "Choose one planning or investigation step."})
        pairs = set()
        edges = []
        steps = []
        for spec, row in zip(default_edges(stage_keys), raw):
            if set(row).intersection({"blocked_by", "relates_to", "independent"}):
                spec.update(blocked_by=[], relates_to=[], independent=False)
            spec.update(row)
            key = spec["key"]
            links = spec["blocked_by"] + spec["relates_to"]
            if bool(links) == spec["independent"]:
                raise ValidationError({"detail": "Choose a prerequisite, a parallel step or an independent start."})
            for target in links:
                pair = frozenset((target, key))
                if target == key or target not in stage_keys or pair in pairs:
                    raise ValidationError({"detail": "Use a single relationship between two distinct selected steps."})
                pairs.add(pair)
            edges.extend((key, target) for target in spec["blocked_by"])
            steps.append(spec)
        validate_edges([], edges)
        values["steps"] = steps
        return values


def resolved_steps(project, module, values, defaults):
    """Resolve only a current mapped bot or an active human in this project."""
    stage_defaults = {item["key"]: item for item in defaults["stages"]}
    steps = []
    for spec in values["steps"]:
        key = spec["key"]
        default = stage_defaults[key]
        fallback = module.lead_id if key in PLAN_KEYS else default["owner_id"]
        owner_id = spec.get("owner_id", fallback)
        owner = None
        if owner_id:
            member = active_members(project).select_related("member").filter(member_id=owner_id).first()
            if not member:
                raise ValidationError({"detail": f"Choose an active project member for {default['name']}."})
            owner = member.member
            if owner.is_bot and str(owner.id) != default["owner_id"]:
                raise ValidationError({"detail": f"This agent cannot take {default['name']}."})
        steps.append(
            {
                **spec,
                "name": spec.get("name", default["name"]),
                "description": spec.get("description", default["description"]),
                "owner": owner,
                "role": default["role"] if owner and owner.is_bot else "",
            }
        )
    return steps


def create_step(project, module, actor, spec, state, origin):
    owner = spec["owner"]
    payload = {
        "name": spec["name"],
        "description_html": "<p>" + escape(spec["description"]).replace("\n", "<br>") + "</p>",
        "assignee_ids": [str(owner.id)] if owner else [],
        "state_id": str(state.id),
    }
    serializer = IssueCreateSerializer(
        data=payload,
        context={"project_id": project.id, "workspace_id": project.workspace_id, "default_assignee_id": None},
    )
    serializer.is_valid(raise_exception=True)
    issue = serializer.save()
    ModuleIssue.objects.create(issue=issue, module=module, project=project)
    FlowStep.objects.create(
        issue=issue,
        module=module,
        key=spec["key"],
        role=spec["role"],
        independent=spec["independent"],
        agent=owner if spec["role"] else None,
    )
    transaction.on_commit(
        partial(
            issue_activity.delay,
            type="issue.activity.created",
            requested_data=json.dumps(payload),
            actor_id=str(actor.id),
            issue_id=str(issue.id),
            project_id=str(project.id),
            current_instance=None,
            epoch=int(timezone.now().timestamp()),
            notification=bool(owner and not owner.is_bot),
            origin=origin,
        ),
        robust=True,
    )
    transaction.on_commit(
        partial(
            model_activity.delay,
            model_name="issue",
            model_id=str(issue.id),
            requested_data=payload,
            current_instance=None,
            actor_id=str(actor.id),
            slug=project.workspace.slug,
            origin=origin,
        ),
        robust=True,
    )
    return issue


def relations_for(steps, issues, project, actor):
    return [
        IssueRelation(
            project=project,
            workspace_id=project.workspace_id,
            issue=issues[step["key"]],
            related_issue=issues[other],
            relation_type=kind,
            created_by=actor,
            updated_by=actor,
        )
        for step in steps
        for kind in ("blocked_by", "relates_to")
        for other in step[kind]
    ]


@transaction.atomic
def apply_template(request, project, module_serializer):
    """Validate and create in one transaction. Never retry just the cards."""
    if request.user.is_bot or not active_members(project).filter(member=request.user).exists():
        raise PermissionDenied("A current project member must create the module.")
    flow = FlowInput(data=request.data["flow"])
    flow.is_valid(raise_exception=True)
    values = flow.validated_data
    project = (
        Project.objects.select_for_update(of=("self",))
        .select_related("workspace")
        .get(pk=project.id, archived_at__isnull=True, workspace_id=project.workspace_id)
    )
    fingerprint = digest(request.data)
    existing = (
        Application.objects.filter(project=project, request_id=values["request_id"]).select_related("module").first()
    )
    if existing:
        if existing.payload_hash != fingerprint or existing.creator_id != request.user.id or existing.module.deleted_at:
            raise RevisionConflict("That request already created another module. Reload before starting a new one.")
        return existing.module, False

    defaults = defaults_for(project)
    suggested = defaults["repositories"]
    if values["template"] == "cosmetic":
        suggested = {key: name for key, name in suggested.items() if key == "res"}
    repositories = values.get("repositories", list(suggested.values()))
    if not set(repositories).issubset(defaults["repositories"].values()):
        raise ValidationError({"detail": "Choose a repository configured for this project."})
    state = State.objects.filter(project=project, group=StateGroup.UNSTARTED).first()
    if not state:
        raise ValidationError({"detail": "Add a Todo state to this project before using a template."})

    assigned = {member.id for member in module_serializer.validated_data.get("member_ids", [])}
    if lead := module_serializer.validated_data.get("lead"):
        assigned.add(lead.id)
    if assigned and active_members(project).filter(member_id__in=assigned).count() != len(assigned):
        raise ValidationError({"detail": "Choose current members of this project."})

    module = module_serializer.save()
    Application.objects.create(
        module=module,
        project=project,
        request_id=values["request_id"],
        payload_hash=fingerprint,
        template=values["template"],
        repositories=repositories,
        qa=values.get("qa", defaults["qa"]),
        creator=request.user,
    )
    steps = resolved_steps(project, module, values, defaults)
    origin = base_host(request=request, is_app=True)
    issues = {step["key"]: create_step(project, module, request.user, step, state, origin) for step in steps}
    add_relations(relations_for(steps, issues, project, request.user), ignore_conflicts=False)
    plan = next((issues[key] for key in PLAN_KEYS if key in issues), next(iter(issues.values())))
    suggested_brief = next(item["brief"] for item in defaults["templates"] if item["key"] == values["template"])
    initial = {**suggested_brief, **{key: values[key] for key in BRIEF_FIELDS if key in values}}
    initial["outcome"] = initial.get("outcome") or module.description[:2000]
    update_brief(plan, request.user, {"version": 0, **initial})
    from .tasks import wake_module

    wake_module(module.id)
    return module, True
