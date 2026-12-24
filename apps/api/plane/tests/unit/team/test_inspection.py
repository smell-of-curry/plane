# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Exercise the registered profile endpoint as members, workspace admins and removed users."""

from datetime import timedelta
from types import SimpleNamespace
from uuid import uuid4

import pytest
from django.utils.timezone import now

from plane.db.models import (
    Issue,
    IssueAssignee,
    Module,
    ModuleIssue,
    Project,
    ProjectMember,
    State,
    User,
    Workspace,
    WorkspaceMember,
)
from plane.team.models import Agent, Audit, Job, Message, Participant, Profile, Request, Room
from plane.team.work import shared_work
from plane.teamflow.models import FlowStep
from plane.teamqa.models import Build, Check, Review

pytestmark = [pytest.mark.unit, pytest.mark.django_db]

PRIVATE = "never-serialize-private-history"


def _person(workspace, name, *, role=15, bot=False):
    username = uuid4().hex
    person = User.objects.create(username=username, email=f"{username}@example.test", display_name=name, is_bot=bot)
    WorkspaceMember.objects.create(workspace=workspace, member=person, role=role)
    return person


def _project(workspace, identifier, users):
    project = Project.objects.create(workspace=workspace, name=identifier, identifier=identifier)
    for user in users:
        ProjectMember.objects.create(project=project, member=user, role=15)
    state = State.objects.create(project=project, name="Todo", color="#663399", group="unstarted")
    return Issue.objects.create(project=project, name=PRIVATE, state=state)


@pytest.fixture
def env(workspace, create_user, session_client, mock_celery):
    bot = _person(workspace, "Engineer", bot=True)
    member = _person(workspace, "Developer")
    issue = _project(workspace, "TEAM", [create_user, member, bot])
    hidden = _project(workspace, "OTHER", [bot])
    profile = Profile.objects.create(workspace=workspace, user=bot, preferences={"personal": PRIVATE})
    agent = Agent.objects.create(
        profile=profile,
        owner=create_user,
        role="engineer",
        bot=PRIVATE,
        space=PRIVATE,
        paused=False,
        permissions=["chat", "work"],
        daily_limit=30,
        concurrency=2,
    )
    agent.projects.add(issue.project, hidden.project)
    return SimpleNamespace(
        ws=workspace,
        admin=create_user,
        bot=bot,
        member=member,
        agent=agent,
        client=session_client,
        issue=issue,
        hidden=hidden,
        path=f"/api/workspaces/{workspace.slug}/team/agents/{bot.id}/activity/",
    )


def _job(env, *, status="completed", issue=None, message=None, kind="work", **fields):
    if message:
        project = message.room.project
        kind = "reply"
    else:
        issue = issue or env.issue
        project = issue.project
    return Job.objects.create(
        key=str(uuid4()),
        agent=env.agent,
        status=status,
        issue=issue,
        message=message,
        project=project,
        kind=kind,
        context={"prompt": PRIVATE, "answers": [PRIVATE]},
        external_id=PRIVATE,
        result=fields.pop("result", {"reason": PRIVATE, "observations": [PRIVATE]}),
        **fields,
    )


def _room(env, viewer, *, kind="direct", project=None):
    room = Room.objects.create(workspace=env.ws, kind=kind, name=PRIVATE, creator=viewer, project=project)
    for user in [viewer, env.bot]:
        Participant.objects.create(room=room, user=user)
    return Message.objects.create(room=room, author=viewer, text=PRIVATE)


def _read(env):
    response = env.client.get(env.path)
    assert response.status_code == 200, response.content
    assert PRIVATE.encode() not in response.content
    assert "no-store" in response["Cache-Control"]
    return response.json()


def test_directory_and_dm_share_current_work_without_disclosing_private_chats(env, monkeypatch):
    from plane.team.runtime import reply_context
    from plane.teamflow.models import FlowStep

    def directory():
        response = env.client.get(f"/api/workspaces/{env.ws.slug}/team/index/")
        assert response.status_code == 200
        assert PRIVATE.encode() not in response.content
        return [p for p in response.json()["people"] if p["id"] == str(env.bot.id)]

    _job(env, issue=env.hidden, status="running")
    _job(env, message=_room(env, env.member), status="running")
    assert directory()[0]["work"] == []
    issue = env.issue
    issue.name = "Coding"
    issue.save(update_fields=["name"])
    _job(env, status="completed")
    run = directory()[0]["runs"][0]
    assert run["identifier"] == f"TEAM-{env.issue.sequence_id}"
    assert run["status"] == "completed"
    assert "context" not in run and "result" not in run and PRIVATE not in str(run)
    assert run["updated_at"]
    assert isinstance(shared_work(env.ws.id, {env.bot.id: {issue.project_id}}).get(env.bot.id, []), list)
    IssueAssignee.objects.create(workspace=env.ws, project=issue.project, issue=issue, assignee=env.bot)
    assert directory()[0]["work"][0]["status"] == "assigned"
    assert directory()[0]["work"][0]["updated_at"]
    module = Module.objects.create(workspace=env.ws, project=issue.project, name="Shared feature", status="in-progress")
    ModuleIssue.objects.create(module=module, issue=issue, workspace=env.ws, project=issue.project)
    step = FlowStep.objects.create(
        module=module, issue=issue, key="coding", agent=env.bot, status="waiting", checkpoint=PRIVATE, hold=PRIVATE
    )
    tasks = directory()[0]["work"]
    assert len(tasks) == 1 and tasks[0]["status"] == "waiting"
    assert tasks[0]["name"] == "Shared feature · Coding"
    message = _room(env, env.admin)
    message.text = "What are you working on?"
    message.room.name = "Conversation"
    message.save(update_fields=["text"])
    message.room.save(update_fields=["name"])
    context = reply_context(_job(env, message=message))
    assert context["shared_project_summary"]["agent_assignments"] == tasks
    assert context["shared_project_summary"]["project_codes"] == ["TEAM"]
    assert "requester_assignments" not in context["shared_project_summary"]
    assert PRIVATE not in str(context)
    _job(env, status="running", due=now() + timedelta(minutes=2))
    assert directory()[0]["work"][0]["status"] == "running"
    issue.is_draft = True
    issue.save(update_fields=["is_draft"])
    assert directory()[0]["work"] == []
    monkeypatch.setenv("TEAM_PRIVATE_PROJECTS", str(step.module.project_id))
    assert directory() == []


def test_admin_cannot_detect_other_members_messages_or_other_projects_even_in_counts(env):
    visible = _job(env, kind="qa", status="failed")
    initial = _read(env)
    assert initial["counts"] == {"total": 1, "failed": 1}
    assert initial["entries"][0]["id"] == str(visible.id)
    assert initial["entries"][0]["identifier"] == f"TEAM-{env.issue.sequence_id}"
    assert "failure" not in initial["entries"][0]
    _job(env, issue=env.hidden, status="failed")
    _job(env, message=_room(env, env.member), status="running")
    _job(env, message=_room(env, env.member, project=env.issue.project), status="failed")
    _job(env, message=_room(env, env.member, kind="group", project=env.issue.project))
    _job(env, issue=env.issue, message=_room(env, env.member, project=env.issue.project))
    assert _read(env) == initial
    env.client.force_authenticate(user=env.member)
    result = _read(env)
    assert result["counts"] == {"total": 4, "failed": 2}
    assert sum(entry["kind"] == "reply" for entry in result["entries"]) == 3
    assert "limits" not in result and "audit" not in result and "maximum" not in result


def test_authorized_room_jobs_disappear_when_membership_or_source_is_removed(env):
    message = _room(env, env.admin, kind="group", project=env.issue.project)
    _job(env, message=message)
    entry = _read(env)["entries"][0]
    assert entry["room_id"] == str(message.room_id)
    assert "identifier" not in entry
    Participant.objects.filter(room=message.room, user=env.admin).delete()
    assert not _read(env)["entries"]
    own = _room(env, env.admin)
    _job(env, message=own)
    assert _read(env)["counts"]["total"] == 1
    Message.objects.filter(pk=own.id).update(deleted=True)
    assert not _read(env)["entries"]


def test_live_entries_take_priority_and_only_generic_failure_classes_are_shown(env):
    old = now() - timedelta(days=2)
    _job(env, status="running", created_at=old, updated_at=old, due=now() + timedelta(minutes=3))
    for _ in range(15):
        _job(env)
    _job(env, status="pending", due=now() + timedelta(minutes=5))
    _job(env, status="failed", result={"reason": "The service was unavailable after retries.", "secret": PRIVATE})
    _job(env, result={"outcome": "waiting", "prompt": PRIVATE})
    data = _read(env)
    assert len(data["entries"]) == 12
    assert data["counts"] == {"total": 18, "failed": 1}
    pending, working = data["entries"][:2]
    assert pending["status"] == "pending" and pending["retry_at"]
    assert working["working_since"] == working["updated_at"] and working["lease_until"]
    assert any(entry.get("failure") == "unavailable" for entry in data["entries"])
    assert any(entry["status"] == "waiting" for entry in data["entries"])


def test_admin_limits_are_audited_and_stale_edits_do_not_overwrite_settings(env):
    Audit.objects.create(
        workspace=env.ws,
        actor=env.admin,
        action="agent_settings",
        target=str(env.agent.id),
        detail={"paused": False, "permissions": ["chat", PRIVATE], "token": PRIVATE},
    )
    Audit.objects.create(
        workspace=env.ws,
        actor=env.admin,
        action="agent_failed",
        target=str(env.agent.id),
        detail={"reason": PRIVATE},
    )
    other = Workspace.objects.create(name="Foreign", slug="foreign", owner=env.admin)
    Audit.objects.create(
        workspace=other,
        actor=env.admin,
        action="agent_settings",
        target=str(env.agent.id),
        detail={"paused": True, "permissions": ["review"]},
    )
    existing = _read(env)
    assert existing["limits"] == {"daily_limit": 30, "concurrency": 2}
    assert len(existing["audit"]) == 1
    assert existing["audit"][0]["permissions"] == ["chat"]
    payload = {"daily_limit": 40, "concurrency": 3, "expected": existing["limits"]}
    result = env.client.post(env.path, payload, format="json")
    assert result.status_code == 200, result.content
    env.agent.refresh_from_db()
    assert (env.agent.daily_limit, env.agent.concurrency) == (40, 3)
    assert not env.agent.paused and env.agent.permissions == ["chat", "work"]
    assert _read(env)["audit"][0]["action"] == "agent_limits"
    assert env.client.post(env.path, payload, format="json").status_code == 409
    assert env.client.post(env.path, {"daily_limit": 40}, format="json").status_code == 200
    assert Audit.objects.filter(workspace=env.ws, action="agent_limits").count() == 1
    env.client.force_authenticate(user=env.member)
    assert env.client.post(env.path, {"daily_limit": 10}, format="json").status_code == 403


@pytest.mark.parametrize(
    "payload",
    [
        {},
        {"daily_limit": True},
        {"daily_limit": 0},
        {"daily_limit": 101},
        {"concurrency": 5},
        {"concurrency": 1.5},
        {"daily_limit": "30"},
        {"paused": True, "concurrency": 1},
    ],
)
def test_unsafe_or_unrelated_updates_are_rejected(env, payload):
    assert env.client.post(env.path, payload, format="json").status_code == 400
    assert not Audit.objects.filter(action="agent_limits").exists()


def test_inactive_or_unshared_agents_and_removed_users_have_no_history(env):
    _job(env)
    ProjectMember.objects.filter(project=env.issue.project, member=env.admin).update(is_active=False)
    assert env.client.get(env.path).status_code == 404
    assert env.client.post(env.path, {"daily_limit": 10}, format="json").status_code == 404
    env.client.force_authenticate(user=env.member)
    WorkspaceMember.objects.filter(workspace=env.ws, member=env.bot).update(is_active=False)
    assert env.client.get(env.path).status_code == 404
    WorkspaceMember.objects.filter(workspace=env.ws, member=env.member).update(is_active=False)
    assert env.client.get(env.path).status_code == 403


def _directory(env):
    response = env.client.get(f"/api/workspaces/{env.ws.slug}/team/index/")
    assert response.status_code == 200, response.content
    assert PRIVATE.encode() not in response.content
    return [p for p in response.json()["people"] if p["id"] == str(env.bot.id)][0]


def _qa_agent(env):
    env.agent.role = "qa"
    env.agent.permissions = ["qa"]
    env.agent.save(update_fields=["role", "permissions"])
    env.issue.name = "Review"
    env.issue.save(update_fields=["name"])


def _work_request(env, *, author, recipient, issue, text=PRIVATE, resolved=False, project=None):
    project = project or issue.project
    room = Room.objects.create(
        workspace=env.ws, kind="direct", name=PRIVATE, creator=author, project=project, purpose="work"
    )
    Participant.objects.create(room=room, user=author)
    Participant.objects.create(room=room, user=recipient)
    message = Message.objects.create(room=room, author=author, text=text, item=issue)
    return Request.objects.create(
        message=message,
        recipient=recipient,
        issue=issue,
        kind="question",
        answer=PRIVATE,
        resolved_at=now() if resolved else None,
    )


def test_qa_summary_uses_live_review_state_without_private_text(env):
    _qa_agent(env)
    review = Review.objects.create(
        issue=env.issue, project=env.issue.project, workspace=env.ws, reason=PRIVATE, observation={"note": PRIVATE}
    )
    hidden = Review.objects.create(issue=env.hidden, project=env.hidden.project, workspace=env.ws, reason=PRIVATE)
    other = Workspace.objects.create(name="Foreign", slug=f"foreign-{uuid4().hex[:8]}", owner=env.admin)
    foreign_issue = _project(other, "FGN", [env.bot])
    Review.objects.create(issue=foreign_issue, project=foreign_issue.project, workspace=other, reason=PRIVATE)
    person = _directory(env)
    assert person["qa"] == [
        {
            "identifier": f"TEAM-{env.issue.sequence_id}",
            "updated_at": person["qa"][0]["updated_at"],
            "status": "waiting",
        }
    ]
    assert person["qa"][0]["updated_at"]
    assert person["work"][0]["status"] == "waiting"
    assert person["work"][0]["identifier"] == f"TEAM-{env.issue.sequence_id}"
    assert hidden.issue.project.identifier not in str(person["qa"])
    build = Build.objects.create(
        review=review, fingerprint="a" * 64, evidence={"secret": PRIVATE}, questions=PRIVATE, prepared_at=now()
    )
    Check.objects.create(build=build, spec={"action": PRIVATE}, signature="b" * 64, status="blocked")
    person = _directory(env)
    assert person["qa"][0]["status"] == "waiting"
    assert PRIVATE not in str(person["qa"]) and PRIVATE not in str(person["work"])
    build.questions = ""
    build.save(update_fields=["questions"])
    person = _directory(env)
    assert person["qa"][0]["status"] == "held"
    Check.objects.filter(build=build).update(status="passed")
    person = _directory(env)
    assert person["qa"][0]["status"] == "delivered"
    review.paused = True
    review.save(update_fields=["paused"])
    person = _directory(env)
    assert person["qa"][0]["status"] == "paused"
    env.issue.state.group = "completed"
    env.issue.state.save(update_fields=["group"])
    person = _directory(env)
    assert person["qa"] == [] and person["work"] == []


def test_admin_wait_shows_only_the_request_while_task_fields_hide_the_dm(env):
    env.issue.name = "Coding"
    env.issue.save(update_fields=["name"])
    outgoing = _work_request(env, author=env.bot, recipient=env.member, issue=env.issue, text="Which route?")
    _work_request(env, author=env.bot, recipient=env.member, issue=env.issue, text="Which route?")
    _work_request(env, author=env.member, recipient=env.bot, issue=env.issue, text="Which route?")
    _work_request(env, author=env.bot, recipient=env.member, issue=env.issue, resolved=True)
    _work_request(env, author=env.bot, recipient=env.member, issue=env.hidden)
    person = _directory(env)
    assert person["waiting"][0]["summary"] == "Which route?"
    assert person["questions"] == [
        {
            "identifier": f"TEAM-{env.issue.sequence_id}",
            "updated_at": person["questions"][0]["updated_at"],
            "status": "waiting",
        }
    ]
    assert person["work"][0]["status"] == "waiting"
    blob = str(person["questions"]) + str(person["work"])
    assert PRIVATE not in blob
    assert str(env.member.id) not in blob and str(outgoing.recipient_id) not in blob
    assert "recipient" not in person["questions"][0] and "text" not in person["questions"][0]
    outgoing.resolved_at = now()
    outgoing.save(update_fields=["resolved_at"])
    Request.objects.filter(issue=env.issue, message__author=env.bot, resolved_at=None).update(resolved_at=now())
    person = _directory(env)
    assert person["questions"] == [] and person["work"] == []


def test_stale_module_pauses_do_not_replace_live_workflow(env):
    env.issue.name = "Coding"
    env.issue.save(update_fields=["name"])
    IssueAssignee.objects.create(workspace=env.ws, project=env.issue.project, issue=env.issue, assignee=env.bot)
    module = Module.objects.create(
        workspace=env.ws, project=env.issue.project, name="Shared feature", status="completed"
    )
    ModuleIssue.objects.create(module=module, issue=env.issue, workspace=env.ws, project=env.issue.project)
    FlowStep.objects.create(module=module, issue=env.issue, key="coding", agent=env.bot, status="waiting")
    person = _directory(env)
    assert person["work"][0]["status"] == "assigned"
    module.status = "paused"
    module.save(update_fields=["status"])
    person = _directory(env)
    assert person["work"][0]["status"] == "paused"
    module.status = "in-progress"
    module.save(update_fields=["status"])
    person = _directory(env)
    assert person["work"][0]["status"] == "waiting"
