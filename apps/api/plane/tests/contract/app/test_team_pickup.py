# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Pickup claims one ready unassigned coding item and refuses unsafe leftovers."""

import json
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from types import SimpleNamespace
from unittest.mock import Mock
from uuid import uuid4

import pytest
from django.db import close_old_connections, connections

from plane.db.models import (
    DEFAULT_STATES,
    Issue,
    IssueAssignee,
    IssueLabel,
    IssueLink,
    IssueRelation,
    Label,
    Module,
    ModuleIssue,
    Project,
    ProjectMember,
    State,
    User,
    WorkspaceMember,
)
from plane.team import agents as runtime_agents
from plane.team.models import Agent, Profile
from plane.teamflow.engine import reconcile
from plane.teamflow.models import Application, Brief, FlowStep, WorkRun
from plane.teamflow.pickup import sweep

pytestmark = [pytest.mark.contract, pytest.mark.django_db]


def member(workspace, project, *, name, role=15, bot=False):
    user = User.objects.create(username=uuid4().hex, email=f"{uuid4().hex}@example.test", display_name=name, is_bot=bot)
    WorkspaceMember.objects.create(workspace=workspace, member=user, role=role)
    ProjectMember.objects.create(project=project, member=user, role=role)
    return user


@pytest.fixture
def team(workspace, create_user, session_client, mock_celery, settings, monkeypatch):
    settings.WEB_URL = "https://workspace.example.test"
    project = Project.objects.create(
        workspace=workspace, identifier="TEAM", name="Example", project_lead=create_user, module_view=True
    )
    ProjectMember.objects.create(project=project, member=create_user, role=20)
    engineer = member(workspace, project, name="Engineer", bot=True)
    reviewer = member(workspace, project, name="Reviewer", bot=True)
    artist = member(workspace, project, name="Artist")
    for state in DEFAULT_STATES:
        State.objects.create(project=project, **state)
    profile = Profile.objects.create(workspace=workspace, user=engineer)
    worker = Agent.objects.create(
        profile=profile,
        owner=create_user,
        role="engineer",
        space="space",
        bot="engineer",
        paused=False,
        permissions=["work"],
        concurrency=1,
        daily_limit=30,
    )
    worker.projects.add(project)
    mapping = {"engineer": engineer, "reviewer": reviewer}
    agents = SimpleNamespace(
        agent_for=lambda wid, pid, role: mapping.get(role),
        dispatch_work=Mock(return_value=True),
        cancel_work=Mock(return_value=True),
        inspect_work=Mock(return_value="queued"),
        ask=Mock(side_effect=lambda *args, **kwargs: str(uuid4())),
        request_answer=lambda request_id, agent_id: None,
    )
    for name, value in vars(agents).items():
        monkeypatch.setattr(runtime_agents, name, value)
    monkeypatch.setenv("TEAM_QA_FORGEJO_URL", "https://forge.example.test")
    policy = {"owner": "test", "repositories": {"beh": "server", "res": "resources"}, "coordinate": True}
    monkeypatch.setenv("TEAM_QA_PROJECTS", json.dumps({str(project.id): policy}))
    monkeypatch.setattr("plane.team.access.redis_instance", Mock())
    woken = []
    monkeypatch.setattr("plane.teamflow.pickup.wake_issue", woken.append)
    return SimpleNamespace(
        project=project,
        lead=create_user,
        artist=artist,
        engineer=engineer,
        worker=worker,
        reviewer=reviewer,
        agents=agents,
        client=session_client,
        workspace=workspace,
        woken=woken,
        root=f"/api/workspaces/{workspace.slug}/projects/{project.id}",
    )


def body(team, **more):
    return {
        "name": f"Sample feature {uuid4()}",
        "status": "in-progress",
        "lead_id": str(team.lead.id),
        "flow": {
            "request_id": str(uuid4()),
            "template": "feature",
            "outcome": "Make the paper plane controllable.",
            "acceptance": "A second player sees the same flight.",
            "steps": [
                {"key": "planning"},
                {"key": "assets", "owner_id": str(team.artist.id)},
                {"key": "coding", "owner_id": None},
                {"key": "review"},
            ],
            **more,
        },
    }


def create(team, payload=None):
    response = team.client.post(f"{team.root}/modules/", payload or body(team), format="json")
    assert response.status_code == 201, response.content
    return SimpleNamespace(
        **{step.key.replace("-", "_"): step.issue for step in FlowStep.objects.filter(module_id=response.data["id"])}
    )


def move(issue, group):
    issue.refresh_from_db()
    issue.state = State.objects.get(project=issue.project, group=group)
    issue.save(update_fields=["state", "updated_at"])


def ready_step(team):
    cards = create(team)
    move(cards.planning, "completed")
    coding = FlowStep.objects.get(issue=cards.coding)
    assert coding.role == ""
    assert not IssueAssignee.objects.filter(issue=cards.coding).exists()
    return cards


def standalone(
    team, *, name="Loose work", label="Coding", outcome="Steer the plane.", acceptance="Both players see it."
):
    module = Module.objects.create(project=team.project, name=f"Solo {uuid4()}", status="in-progress")
    issue = Issue.objects.create(
        name=name,
        project=team.project,
        workspace=team.workspace,
        state=State.objects.get(project=team.project, group="unstarted"),
    )
    ModuleIssue.objects.create(project=team.project, issue=issue, module=module)
    if outcome is not None:
        Brief.objects.create(
            issue=issue,
            project_id=team.project.id,
            workspace_id=team.workspace.id,
            outcome=outcome,
            acceptance=acceptance or "",
            updated_by=team.lead,
            version=1,
        )
    if label:
        tag, _ = Label.objects.get_or_create(name=label, project=team.project, workspace=team.workspace)
        IssueLabel.objects.create(issue=issue, label=tag, project=team.project, workspace=team.workspace)
    return module, issue


def test_claims_one_blank_role_coding_step_and_wakes_workflow(team):
    cards = ready_step(team)
    later = ready_step(team)
    claimed = sweep(team.project, team.worker)
    assert claimed == cards.coding.id
    step = FlowStep.objects.get(issue=cards.coding)
    assert step.role == "engineer"
    assert step.agent_id == team.engineer.id
    assert list(IssueAssignee.objects.filter(issue=cards.coding).values_list("assignee_id", flat=True)) == [
        team.engineer.id
    ]
    assert team.woken == [cards.coding.id]
    assert FlowStep.objects.get(issue=later.coding).role == ""
    assert not IssueAssignee.objects.filter(issue=later.coding).exists()
    reconcile(cards.coding.id)
    team.agents.dispatch_work.assert_called_once()
    assert WorkRun.objects.filter(step_id=cards.coding.id).count() == 1
    assert sweep(team.project, team.worker) is None


def test_refuses_assigned_paused_manual_blocked_or_linked_work(team):
    cards = ready_step(team)
    IssueAssignee.objects.create(project=team.project, issue=cards.coding, assignee=team.artist)
    assert sweep(team.project, team.worker) is None
    IssueAssignee.objects.filter(issue=cards.coding).delete()

    FlowStep.objects.filter(issue=cards.coding).update(status="paused")
    assert sweep(team.project, team.worker) is None
    FlowStep.objects.filter(issue=cards.coding).update(status="manual")
    assert sweep(team.project, team.worker) is None
    FlowStep.objects.filter(issue=cards.coding).update(status="idle")

    blocker = Issue.objects.create(
        name="Need art",
        project=team.project,
        workspace=team.workspace,
        state=State.objects.get(project=team.project, group="unstarted"),
    )
    IssueRelation.objects.create(
        project=team.project, issue=cards.coding, related_issue=blocker, relation_type="blocked_by"
    )
    assert sweep(team.project, team.worker) is None
    IssueRelation.objects.filter(issue=cards.coding, related_issue=blocker).delete()

    IssueLink.objects.create(
        project=team.project, issue=cards.coding, url="https://forge.example.test/test/server/pulls/1"
    )
    assert sweep(team.project, team.worker) is None
    assert FlowStep.objects.get(issue=cards.coding).role == ""
    assert not team.woken


def test_refuses_incomplete_plan_or_missing_brief(team):
    cards = create(team)
    assert sweep(team.project, team.worker) is None
    move(cards.planning, "completed")
    Brief.objects.filter(issue=cards.planning).update(acceptance="")
    assert sweep(team.project, team.worker) is None
    assert not IssueAssignee.objects.filter(issue=cards.coding).exists()


def test_refuses_paused_engineer_or_full_concurrency(team):
    ready_step(team)
    team.worker.paused = True
    team.worker.save(update_fields=["paused"])
    assert sweep(team.project, team.worker) is None
    team.worker.paused = False
    team.worker.permissions = ["coordinate"]
    team.worker.save(update_fields=["paused", "permissions"])
    assert sweep(team.project, team.worker) is None
    team.worker.permissions = ["work"]
    team.worker.save(update_fields=["permissions"])
    claimed = sweep(team.project, team.worker)
    assert claimed
    WorkRun.objects.create(step_id=claimed, agent_id=team.engineer.id, input_hash="x", phase="queued")
    module, issue = standalone(team)
    assert sweep(team.project, team.worker) is None
    assert not IssueAssignee.objects.filter(issue=issue).exists()
    assert module.status == "in-progress"


def test_standalone_needs_human_brief_and_explicit_label(team):
    module, titled = standalone(team, name="Coding", label=None)
    assert sweep(team.project, team.worker) is None
    assert not FlowStep.objects.filter(issue=titled).exists()

    _, unlabeled = standalone(team, name="Ready for development", label="Docs")
    assert sweep(team.project, team.worker) is None

    _, bot_brief = standalone(team, label="Ready for development")
    Brief.objects.filter(issue=bot_brief).update(updated_by=team.engineer)
    assert sweep(team.project, team.worker) is None

    _, empty = standalone(team, outcome="Steer the plane.", acceptance="")
    assert sweep(team.project, team.worker) is None

    claimed = sweep(team.project, team.worker)
    assert claimed is None

    module, issue = standalone(team, label="Ready for development")
    claimed = sweep(team.project, team.worker)
    assert claimed == issue.id
    step = FlowStep.objects.get(issue=issue)
    assert step.key == "coding"
    assert step.independent
    assert step.agent_id == team.engineer.id
    assert Application.objects.filter(module=module).exists()
    assert team.woken == [issue.id]
    reconcile(issue.id)
    team.agents.dispatch_work.assert_called_once()


def test_standalone_does_not_enrol_registered_or_shared_modules(team):
    cards = ready_step(team)
    FlowStep.objects.filter(issue=cards.coding).update(status="paused")
    module = Module.objects.get(pk=FlowStep.objects.get(issue=cards.coding).module_id)
    extra = Issue.objects.create(
        name="Also coding",
        project=team.project,
        workspace=team.workspace,
        state=State.objects.get(project=team.project, group="unstarted"),
    )
    ModuleIssue.objects.create(project=team.project, issue=extra, module=module)
    Brief.objects.create(
        issue=extra,
        project_id=team.project.id,
        workspace_id=team.workspace.id,
        outcome="Steer the plane.",
        acceptance="Both players see it.",
        updated_by=team.lead,
        version=1,
    )
    tag = Label.objects.create(name="Coding", project=team.project, workspace=team.workspace)
    IssueLabel.objects.create(issue=extra, label=tag, project=team.project, workspace=team.workspace)
    assert sweep(team.project, team.worker) is None
    assert not FlowStep.objects.filter(issue=extra).exists()

    other = Module.objects.create(project=team.project, name="Other", status="in-progress")
    _, shared = standalone(team)
    ModuleIssue.objects.create(project=team.project, issue=shared, module=other)
    assert sweep(team.project, team.worker) is None
    assert not FlowStep.objects.filter(issue=shared).exists()


@pytest.mark.django_db(transaction=True)
def test_concurrent_sweeps_claim_once(team):
    cards = ready_step(team)
    barrier = Barrier(2, timeout=10)

    def claim():
        close_old_connections()
        try:
            barrier.wait()
            return sweep(team.project, team.worker)
        finally:
            connections.close_all()

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = [job.result(timeout=20) for job in [pool.submit(claim) for _ in range(2)]]
    assert results.count(cards.coding.id) == 1
    assert results.count(None) == 1
    assert IssueAssignee.objects.filter(issue=cards.coding).count() == 1
    assert FlowStep.objects.get(issue=cards.coding).agent_id == team.engineer.id
