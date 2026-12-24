# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Nora asks one focused planning question per sweep, with daily and privacy limits."""

from datetime import timedelta
from unittest.mock import Mock
from uuid import uuid4

import pytest
from django.db import connection
from django.test.utils import CaptureQueriesContext
from django.utils import timezone

from plane.db.models import (
    DEFAULT_STATES,
    Issue,
    IssueAssignee,
    IssueRelation,
    Module,
    ModuleIssue,
    Project,
    ProjectMember,
    State,
    User,
    WorkspaceMember,
)
from plane.team.models import Agent, Message, Profile, Request, Room, Update
from plane.team.planning import sweep
from plane.teamflow.models import Brief, FlowStep

pytestmark = [pytest.mark.contract, pytest.mark.django_db]

SECRET = "private-dm-body-must-not-leak"
ANSWER = "private-answer-must-not-leak"


def _user(name, *, bot=False):
    token = uuid4().hex[:10]
    return User.objects.create(email=f"{token}@plan.test", username=token, display_name=name, is_bot=bot)


def _member(workspace, project, user, role=15):
    WorkspaceMember.objects.get_or_create(workspace=workspace, member=user, defaults={"role": role})
    ProjectMember.objects.create(project=project, member=user, workspace=workspace, role=role)
    return user


def _states(project):
    for state in DEFAULT_STATES:
        State.objects.create(project=project, **state)
    return {row.group: row for row in State.all_state_objects.filter(project=project)}


def _issue(project, name, group="unstarted", **kwargs):
    states = {row.group: row for row in State.all_state_objects.filter(project=project)}
    return Issue.objects.create(name=name, project=project, workspace=project.workspace, state=states[group], **kwargs)


def _agent(workspace, project, owner):
    user = _user("Nora", bot=True)
    _member(workspace, project, user)
    profile = Profile.objects.create(workspace=workspace, user=user, timezone="UTC")
    agent = Agent.objects.create(
        profile=profile,
        owner=owner,
        role="manager",
        space="space",
        bot="nora",
        paused=False,
        permissions=["coordinate"],
    )
    agent.projects.add(project)
    return agent


@pytest.fixture
def env(workspace, create_user, monkeypatch):
    monkeypatch.setattr("plane.team.access.redis_instance", Mock())
    project = Project.objects.create(
        name="Plan", identifier="PLN", workspace=workspace, created_by=create_user, project_lead=create_user
    )
    ProjectMember.objects.create(project=project, member=create_user, workspace=workspace, role=20)
    _states(project)
    teammate = _member(workspace, project, _user("Teammate"))
    guest = _user("Guest")
    WorkspaceMember.objects.create(workspace=workspace, member=guest, role=5)
    Profile.objects.create(workspace=workspace, user=create_user, timezone="UTC")
    Profile.objects.create(workspace=workspace, user=teammate, timezone="UTC")
    manager = _agent(workspace, project, create_user)
    return {
        "workspace": workspace,
        "lead": create_user,
        "teammate": teammate,
        "guest": guest,
        "project": project,
        "manager": manager,
    }


def _module(env, name="Flight"):
    return Module.objects.create(project=env["project"], name=name, status="in-progress", lead=env["lead"])


def _attach(env, module, issue):
    ModuleIssue.objects.create(project=env["project"], issue=issue, module=module)


def _plan(env, module, *, owned=True):
    planning = _issue(env["project"], "Planning", group="completed", description_html="<p>Ship the flight.</p>")
    _attach(env, module, planning)
    if owned:
        IssueAssignee.objects.create(
            issue=planning, assignee=env["lead"], project=env["project"], workspace=env["workspace"]
        )
    return planning


def _asked():
    return list(Request.objects.select_related("message", "issue").order_by("created_at"))


def test_legacy_started_card_asks_owner_once(env):
    module = _module(env)
    _plan(env, module)
    coding = _issue(env["project"], "Wing rig", group="started")
    _attach(env, module, coding)
    first = sweep(env["project"], env["manager"])
    second = sweep(env["project"], env["manager"])
    rows = _asked()
    assert first and second is None
    assert len(rows) == 1
    assert rows[0].issue_id == coding.id
    assert rows[0].recipient_id == env["lead"].id
    assert f"PLN-{coding.sequence_id}" in rows[0].message.text
    assert "Who should own" in rows[0].message.text
    assert "In Progress" in rows[0].message.text or "started" in rows[0].message.text.casefold()


def test_prefers_started_work_over_stale_backlog(env):
    module = _module(env)
    _plan(env, module)
    stale = _issue(env["project"], "Old note")
    live = _issue(env["project"], "Live rig", group="started")
    _attach(env, module, stale)
    _attach(env, module, live)
    Issue.objects.filter(pk=stale.pk).update(updated_at=timezone.now() - timedelta(days=10))
    sweep(env["project"], env["manager"])
    row = Request.objects.get()
    assert row.issue_id == live.id


def test_daily_cap_and_next_day(env):
    module = _module(env)
    _plan(env, module)
    cards = [_issue(env["project"], f"Task {index}", group="started") for index in range(3)]
    for card in cards:
        _attach(env, module, card)
    assert sweep(env["project"], env["manager"])
    assert sweep(env["project"], env["manager"])
    assert sweep(env["project"], env["manager"]) is None
    assert Request.objects.count() == 2
    Request.objects.update(created_at=timezone.now() - timedelta(days=1))
    assert sweep(env["project"], env["manager"])
    assert Request.objects.count() == 3


def test_open_request_blocks_same_card(env):
    module = _module(env)
    _plan(env, module)
    coding = _issue(env["project"], "Wing rig", group="started")
    _attach(env, module, coding)
    IssueAssignee.objects.create(
        issue=coding, assignee=env["teammate"], project=env["project"], workspace=env["workspace"]
    )
    room = Room.objects.create(
        workspace=env["workspace"], project=env["project"], kind="direct", purpose="work", identity="work-open"
    )
    message = Message.objects.create(
        room=room, author=env["manager"].profile.user, text="Need a decision.", item=coding
    )
    Request.objects.create(message=message, recipient=env["teammate"], issue=coding, kind="question")
    assert sweep(env["project"], env["manager"]) is None
    assert Request.objects.count() == 1


def test_missing_module_plan_and_flow_acceptance(env):
    bare = _module(env, "Bare")
    coding = _issue(env["project"], "Coding", group="started")
    _attach(env, bare, coding)
    IssueAssignee.objects.create(issue=coding, assignee=env["lead"], project=env["project"], workspace=env["workspace"])
    assert sweep(env["project"], env["manager"])
    asked = Request.objects.get()
    assert "no Planning" in asked.message.text
    assert bare.name in asked.message.text
    Request.objects.all().delete()
    Message.objects.all().delete()
    Module.objects.filter(pk=bare.pk).update(status="completed")
    flow = _module(env, "Flow")
    planning = _issue(env["project"], "Planning")
    later = _issue(env["project"], "Coding", group="started")
    _attach(env, flow, planning)
    _attach(env, flow, later)
    FlowStep.objects.create(issue=planning, module=flow, key="planning", independent=True)
    FlowStep.objects.create(issue=later, module=flow, key="coding", independent=True)
    Brief.objects.create(
        issue=planning, project_id=env["project"].id, workspace_id=env["workspace"].id, outcome="Fly", acceptance=""
    )
    IssueAssignee.objects.create(
        issue=planning, assignee=env["lead"], project=env["project"], workspace=env["workspace"]
    )
    IssueAssignee.objects.create(issue=later, assignee=env["lead"], project=env["project"], workspace=env["workspace"])
    assert sweep(env["project"], env["manager"])
    asked = Request.objects.get()
    assert asked.issue_id == planning.id
    assert "acceptance" in asked.message.text


def test_unresolved_blocker_and_no_private_leak(env):
    module = _module(env)
    _plan(env, module)
    coding = _issue(env["project"], "Wing rig", group="started")
    blocker = _issue(env["project"], "Need art")
    _attach(env, module, coding)
    _attach(env, module, blocker)
    IssueAssignee.objects.create(
        issue=coding, assignee=env["teammate"], project=env["project"], workspace=env["workspace"]
    )
    IssueAssignee.objects.create(
        issue=blocker, assignee=env["lead"], project=env["project"], workspace=env["workspace"]
    )
    IssueRelation.objects.create(
        issue=coding,
        related_issue=blocker,
        relation_type="blocked_by",
        project=env["project"],
        workspace=env["workspace"],
    )
    room = Room.objects.create(workspace=env["workspace"], kind="direct", identity="dm-secret")
    Message.objects.create(room=room, author=env["teammate"], text=SECRET)
    hidden = Message.objects.create(
        room=Room.objects.create(
            workspace=env["workspace"], project=env["project"], kind="direct", purpose="work", identity="work-secret"
        ),
        author=env["manager"].profile.user,
        text=SECRET,
        item=coding,
    )
    Request.objects.create(message=hidden, recipient=env["teammate"], issue=coding, kind="question", answer=ANSWER)
    Request.objects.filter(message=hidden).update(resolved_at=timezone.now())
    Update.objects.create(project=env["project"], author=env["teammate"], item=coding, text=SECRET, kind="update")
    assert sweep(env["project"], env["manager"])
    asked = Request.objects.exclude(message=hidden).get()
    assert asked.issue_id == coding.id
    assert f"PLN-{blocker.sequence_id}" in asked.message.text
    blob = " ".join(
        Message.objects.filter(author=env["manager"].profile.user).exclude(pk=hidden.pk).values_list("text", flat=True)
    )
    assert SECRET not in asked.message.text
    assert ANSWER not in asked.message.text
    assert SECRET not in blob
    assert env["teammate"].email not in asked.message.text


def test_paused_manager_guest_and_private_project(env, monkeypatch):
    module = _module(env)
    _plan(env, module)
    coding = _issue(env["project"], "Wing rig", group="started")
    _attach(env, module, coding)
    env["manager"].paused = True
    env["manager"].save(update_fields=["paused"])
    assert sweep(env["project"], env["manager"]) is None
    env["manager"].paused = False
    env["manager"].permissions = []
    env["manager"].save(update_fields=["paused", "permissions"])
    assert sweep(env["project"], env["manager"]) is None
    env["manager"].permissions = ["coordinate"]
    env["manager"].save(update_fields=["permissions"])
    monkeypatch.setenv("TEAM_PRIVATE_PROJECTS", str(env["project"].id))
    assert sweep(env["project"], env["manager"]) is None
    monkeypatch.setenv("TEAM_PRIVATE_PROJECTS", "")
    ProjectMember.objects.create(project=env["project"], member=env["guest"], workspace=env["workspace"], role=5)
    IssueAssignee.objects.create(
        issue=coding, assignee=env["guest"], project=env["project"], workspace=env["workspace"]
    )
    assert sweep(env["project"], env["manager"])
    asked = Request.objects.get()
    assert asked.recipient_id != env["guest"].id
    assert asked.recipient_id == env["lead"].id


def test_stale_inactive_project_never_asks(env):
    module = _module(env)
    _plan(env, module)
    coding = _issue(env["project"], "Wing rig", group="started")
    _attach(env, module, coding)
    stale = env["project"]
    Project.objects.filter(pk=stale.pk).update(archived_at=timezone.now())
    assert sweep(stale, env["manager"]) is None
    Project.objects.filter(pk=stale.pk).update(archived_at=None, deleted_at=timezone.now())
    assert sweep(stale, env["manager"]) is None
    assert Request.objects.count() == 0


def test_closed_card_never_picked(env):
    module = _module(env)
    _plan(env, module)
    coding = _issue(env["project"], "Wing rig", group="started")
    _attach(env, module, coding)
    done = State.all_state_objects.get(project=env["project"], group="completed")
    cancelled = State.all_state_objects.get(project=env["project"], group="cancelled")
    Issue.objects.filter(pk=coding.pk).update(state=done)
    assert sweep(env["project"], env["manager"]) is None
    Issue.objects.filter(pk=coding.pk).update(state=cancelled)
    assert sweep(env["project"], env["manager"]) is None
    assert Request.objects.count() == 0


def test_recorded_details_skip_repeat_questions(env):
    module = _module(env)
    planning = _issue(
        env["project"],
        "Planning",
        group="started",
        description_html="<p>Done when the wing flexes twelve degrees under load.</p>",
    )
    later = _issue(env["project"], "Wing rig", group="started")
    _attach(env, module, planning)
    _attach(env, module, later)
    FlowStep.objects.create(issue=planning, module=module, key="planning", independent=True)
    FlowStep.objects.create(issue=later, module=module, key="coding", independent=False)
    IssueAssignee.objects.create(
        issue=planning, assignee=env["lead"], project=env["project"], workspace=env["workspace"]
    )
    IssueAssignee.objects.create(issue=later, assignee=env["lead"], project=env["project"], workspace=env["workspace"])
    IssueRelation.objects.create(
        issue=later,
        related_issue=planning,
        relation_type="relates_to",
        project=env["project"],
        workspace=env["workspace"],
    )
    assert sweep(env["project"], env["manager"]) is None
    assert Request.objects.count() == 0


def test_sweep_query_count_stays_flat_as_open_cards_grow(env):
    module = _module(env)
    _plan(env, module)

    def _card(name):
        coding = _issue(env["project"], name, group="started")
        blocker = _issue(env["project"], f"{name} art")
        _attach(env, module, coding)
        _attach(env, module, blocker)
        FlowStep.objects.create(issue=coding, module=module, key=name, independent=False)
        IssueRelation.objects.create(
            issue=coding,
            related_issue=blocker,
            relation_type="blocked_by",
            project=env["project"],
            workspace=env["workspace"],
        )
        return coding

    _card("Wing 0")
    _card("Wing 1")
    with CaptureQueriesContext(connection) as first:
        asked = sweep(env["project"], env["manager"])
    assert asked
    Request.objects.all().delete()
    Message.objects.all().delete()
    for index in range(2, 18):
        _card(f"Wing {index}")
    with CaptureQueriesContext(connection) as grown:
        again = sweep(env["project"], env["manager"])
    assert again
    assert len(grown.captured_queries) <= len(first.captured_queries) + 2
