# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Current work, waits, QA assignments and idle reasons on the team index, without unrelated private chat."""

from datetime import date
from types import SimpleNamespace
from uuid import uuid4

import pytest
from django.db import connection
from django.test.utils import CaptureQueriesContext
from django.utils.timezone import now

from plane.db.models import (
    Issue,
    IssueActivity,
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
from plane.team.feed import people
from plane.team.models import Agent, Message, Participant, Profile, Request, Room, Update
from plane.team.work import add_directory_work
from plane.teamflow.models import FlowStep
from plane.teamqa.models import Build, Check, Review

pytestmark = [pytest.mark.unit, pytest.mark.django_db]

PRIVATE = "never-serialize-private-history"
REQUEST = "Need the spawn table."


def _person(workspace, name, *, bot=False):
    username = uuid4().hex
    person = User.objects.create(username=username, email=f"{username}@example.test", display_name=name, is_bot=bot)
    WorkspaceMember.objects.create(workspace=workspace, member=person, role=15)
    return person


def _project(workspace, identifier, users):
    project = Project.objects.create(workspace=workspace, name=identifier, identifier=identifier)
    for user in users:
        ProjectMember.objects.create(project=project, member=user, role=15)
    State.objects.create(project=project, name="Doing", color="#663399", group="started")
    return project


def _issue(project, name, *assignees, **fields):
    state = State.objects.get(project=project, group="started")
    issue = Issue.objects.create(project=project, name=name, state=state, **fields)
    for user in assignees:
        IssueAssignee.objects.create(workspace=project.workspace, project=project, issue=issue, assignee=user)
    return issue


def _code(issue):
    return f"{issue.project.identifier}-{issue.sequence_id}"


@pytest.fixture
def env(workspace, create_user, session_client, mock_celery, monkeypatch):
    monkeypatch.setenv("TEAM_INFERENCE_ENABLED", "1")
    bot = _person(workspace, "Engineer", bot=True)
    member = _person(workspace, "Developer")
    project = _project(workspace, "TEAM", [create_user, member, bot])
    hidden = _project(workspace, "OTHER", [bot, member])
    profile = Profile.objects.create(workspace=workspace, user=bot)
    agent = Agent.objects.create(
        profile=profile,
        owner=create_user,
        role="engineer",
        bot=uuid4().hex,
        space=uuid4().hex,
        paused=False,
        permissions=["chat", "work"],
    )
    agent.projects.add(project, hidden)
    return SimpleNamespace(
        ws=workspace,
        admin=create_user,
        bot=bot,
        member=member,
        agent=agent,
        project=project,
        hidden=hidden,
        client=session_client,
    )


def _index(env, viewer=None):
    if viewer is not None:
        env.client.force_authenticate(user=viewer)
    response = env.client.get(f"/api/workspaces/{env.ws.slug}/team/index/")
    if viewer is not None:
        env.client.force_authenticate(user=env.admin)
    assert response.status_code == 200, response.content
    assert PRIVATE.encode() not in response.content
    return {person["id"]: person for person in response.json()["people"]}


def _row(env, user, viewer=None):
    return _index(env, viewer)[str(user.id)]


def _ask(env, author, recipient, issue, *, text=REQUEST, kind="direct", purpose="work", project=None):
    room = Room.objects.create(
        workspace=env.ws,
        kind=kind,
        name="Room",
        creator=author,
        project=project or env.project,
        issue=issue if kind == "issue" else None,
        purpose=purpose,
    )
    for user in (author, recipient):
        Participant.objects.create(room=room, user=user)
    message = Message.objects.create(room=room, author=author, text=text, item=issue)
    # Later chat in a private work room must not enter the shared wait summary.
    if kind == "direct" and purpose == "work":
        Message.objects.create(room=room, author=author, text=PRIVATE, item=issue)
    return Request.objects.create(message=message, recipient=recipient, issue=issue, kind="question")


def test_staff_and_agents_show_dated_work_only_from_shared_projects(env):
    issue = _issue(
        env.project, "Shared", env.member, env.bot, start_date=date(2026, 1, 2), target_date=date(2026, 2, 3)
    )
    _issue(env.hidden, PRIVATE, env.member, env.bot)
    for user in (env.member, env.bot):
        row = _row(env, user)
        assert [task["identifier"] for task in row["work"]] == [_code(issue)]
        task = row["work"][0]
        assert (task["start_date"], task["target_date"]) == ("2026-01-02", "2026-02-03")
        assert (task["status"], task["state_group"]) == ("assigned", "started")
    assert "runs" not in _row(env, env.member)


def test_work_message_names_people_but_keeps_text_and_room_private(env):
    issue = _issue(env.project, "Shared", env.bot)
    request = _ask(env, env.bot, env.member, issue)
    wait = _row(env, env.bot)["waiting"][0]
    assert wait["id"] == f"request:{request.id}" and wait["kind"] == "question"
    assert wait["on"] == [str(env.member.id)] and wait["identifier"] == _code(issue)
    assert wait["summary"] == REQUEST and wait["room_id"] is None and wait["message_id"] is None
    peer = _person(env.ws, "Peer")
    ProjectMember.objects.create(project=env.project, member=peer, role=15)
    member_wait = _row(env, env.bot, peer)["waiting"][0]
    assert member_wait["summary"] == "" and member_wait["room_id"] is None and member_wait["message_id"] is None
    module = Module.objects.create(workspace=env.ws, project=env.project, name="Feature", status="in-progress")
    ModuleIssue.objects.create(module=module, issue=issue, workspace=env.ws, project=env.project)
    FlowStep.objects.create(
        module=module,
        issue=issue,
        key="coding",
        agent=env.bot,
        status="waiting",
        summary="Needs the sprite size.",
        hold=PRIVATE,
        checkpoint=PRIVATE,
    )
    assert _row(env, env.bot)["waiting"][0]["summary"] == REQUEST
    assert _row(env, env.bot, peer)["waiting"][0]["summary"] == "Needs the sprite size."


@pytest.mark.parametrize("kind", ["project", "issue"])
def test_project_discussion_shows_the_question_and_its_link(env, kind):
    issue = _issue(env.project, "Shared", env.bot)
    request = _ask(env, env.bot, env.member, issue, text="Which\n biome?", kind=kind, purpose="")
    wait = _row(env, env.bot)["waiting"][0]
    assert wait["summary"] == "Which biome?"
    assert (wait["room_id"], wait["message_id"]) == (str(request.message.room_id), request.message_id)


def test_private_rooms_and_hidden_projects_never_create_waits(env):
    issue = _issue(env.project, "Shared", env.bot)
    other = _issue(env.hidden, PRIVATE, env.bot)
    _ask(env, env.bot, env.member, issue, purpose="")
    _ask(env, env.bot, env.member, issue, kind="group", purpose="")
    _ask(env, env.bot, env.member, other, project=env.hidden)
    _ask(env, env.bot, env.member, other, kind="project", purpose="", project=env.hidden)
    assert _row(env, env.bot)["waiting"] == []


def test_former_project_member_is_not_named(env):
    issue = _issue(env.project, "Shared", env.bot)
    _ask(env, env.bot, env.member, issue)
    ProjectMember.objects.filter(project=env.project, member=env.member).update(is_active=False)
    assert _row(env, env.bot)["waiting"][0]["on"] == []


def test_staff_question_is_a_wait_but_not_an_assignment(env):
    issue = _issue(env.project, "Shared", env.bot)
    _ask(env, env.member, env.bot, issue)
    row = _row(env, env.member)
    assert row["work"] == [] and row["waiting"][0]["on"] == [str(env.bot.id)]


def test_blockers_name_owners_and_omit_hidden_or_finished_items(env):
    blocked = _issue(env.project, "Blocked", env.bot)
    blocker = _issue(env.project, "Blocker", env.member)
    hidden = _issue(env.hidden, PRIVATE, env.member)
    for target in (blocker, hidden):
        IssueRelation.objects.create(
            workspace=env.ws, project=env.project, issue=blocked, related_issue=target, relation_type="blocked_by"
        )
    waits = _row(env, env.bot)["waiting"]
    assert len(waits) == 1
    assert waits[0]["on"] == [str(env.member.id)]
    assert waits[0]["target"] == {"identifier": _code(blocker), "name": "Blocker"}
    done = State.objects.create(project=env.project, name="Done", color="#663399", group="completed")
    Issue.objects.filter(pk=blocker.pk).update(state=done)
    assert _row(env, env.bot)["waiting"] == []


def test_qa_assignments_count_claims_and_requests_without_check_details(env):
    issue = _issue(env.project, "Review me")
    review = Review.objects.create(issue=issue, project=env.project, workspace=env.ws, reason=PRIVATE)
    build = Build.objects.create(review=review, fingerprint="a" * 64, evidence={"x": PRIVATE}, prepared_at=now())
    for signature, fields in (
        ("b", {"status": "claimed", "tester": env.member}),
        ("c", {"status": "untested", "requested_tester": env.member}),
        ("d", {"status": "passed", "tester": env.member}),
    ):
        Check.objects.create(build=build, spec={"action": PRIVATE}, signature=signature * 64, **fields)
    row = _row(env, env.member)
    assert row["idle"] is None and len(row["checks"]) == 1
    check = row["checks"][0]
    assert (check["identifier"], check["claimed"], check["requested"]) == (_code(issue), 1, 1)
    env.agent.role, env.agent.permissions = "qa", ["qa"]
    env.agent.save(update_fields=["role", "permissions"])
    wait = _row(env, env.bot)["waiting"][0]
    assert (wait["kind"], wait["on"], wait["qa"]) == ("qa_checks", [str(env.member.id)], True)
    Check.objects.filter(build=build).update(status="failed")
    wait = _row(env, env.bot)["waiting"][0]
    assert (wait["kind"], wait["on"]) == ("qa_fix", [])
    review.paused = True
    review.save(update_fields=["paused"])
    assert _row(env, env.member)["checks"] == []


def test_last_activity_ignores_private_messages_and_hidden_projects(env):
    issue = _issue(env.project, "Shared")
    other = _issue(env.hidden, PRIVATE)
    _ask(env, env.member, env.bot, issue)
    fields = {"workspace": env.ws, "actor": env.member, "verb": "created"}
    IssueActivity.objects.create(project=env.hidden, issue=other, **fields)
    assert _row(env, env.member)["last_activity"] is None
    IssueActivity.objects.create(project=env.project, issue=issue, **fields)
    latest = _row(env, env.member)["last_activity"]
    assert latest["identifier"] == _code(issue) and latest["at"]


def test_idle_reasons_match_recorded_state(env, monkeypatch):
    def idle():
        return _row(env, env.bot)["idle"]

    assert idle() == "no_work"
    assert _row(env, env.member)["idle"] == "no_work"
    Agent.objects.filter(pk=env.agent.pk).update(permissions=["chat"])
    _issue(env.project, "Shared", env.bot)
    assert idle() == "chat_only"
    Agent.objects.filter(pk=env.agent.pk).update(permissions=["chat", "work"])
    assert idle() == "not_started"
    for name in ("TEAM_INFERENCE_ENABLED", "TEAM_INFERENCE_URL", "TEAM_INFERENCE_SECRET"):
        monkeypatch.delenv(name, raising=False)
    assert idle() == "automation_off"
    Agent.objects.filter(pk=env.agent.pk).update(paused=True)
    assert idle() == "paused"


def test_query_count_does_not_grow_with_people(env):
    def count():
        directory = people(env.ws.id, env.admin.id)
        with CaptureQueriesContext(connection) as queries:
            add_directory_work(env.ws.id, directory, env.admin.id)
        return len(queries)

    def add(user):
        blocked = _issue(env.project, "Blocked", user)
        blocker = _issue(env.project, "Blocker", env.member)
        IssueRelation.objects.create(
            workspace=env.ws, project=env.project, issue=blocked, related_issue=blocker, relation_type="blocked_by"
        )
        _ask(env, user, env.member, blocked)

    add(env.bot)
    before = count()
    for name in ("One", "Two", "Three"):
        user = _person(env.ws, name)
        ProjectMember.objects.create(project=env.project, member=user, role=15)
        add(user)
    assert count() == before



def test_handoff_uses_only_shared_note_for_same_author_and_card(env):
    issue = _issue(env.project, "Assets", env.bot)
    _ask(env, env.bot, env.member, issue)
    Update.objects.create(project=env.project, author=env.member, item=issue, kind="handoff", text="Unrelated")
    peer = _person(env.ws, "Peer")
    ProjectMember.objects.create(project=env.project, member=peer, role=15)
    assert not _row(env, env.bot, peer)["waiting"][0]["summary"]
    Update.objects.create(project=env.project, author=env.bot, item=issue, kind="handoff", text="Confirm delivery")
    assert _row(env, env.bot, peer)["waiting"][0]["summary"] == "Confirm delivery"
    assert _row(env, env.bot)["waiting"][0]["summary"] == REQUEST


def test_admin_without_project_access_does_not_see_private_request_text(env):
    issue = _issue(env.hidden, "Hidden", env.bot)
    _ask(env, env.bot, env.member, issue, project=env.hidden)
    assert _row(env, env.bot)["waiting"] == []


def test_distinct_private_waits_stay_separate(env):
    issue = _issue(env.project, "Shared", env.bot)
    first = _ask(env, env.bot, env.member, issue, text="Need the spawn table.")
    second = _ask(env, env.bot, env.member, issue, text="Need the biome list.")
    waits = _row(env, env.bot)["waiting"]
    assert {wait["id"] for wait in waits} == {f"request:{first.id}", f"request:{second.id}"}
    assert {wait["summary"] for wait in waits} == {"Need the spawn table.", "Need the biome list."}
    assert _code(issue) in {task["identifier"] for task in _row(env, env.bot)["work"]}


def test_unowned_blocker_keeps_the_linked_item(env):
    blocked = _issue(env.project, "Blocked", env.bot)
    blocker = _issue(env.project, "Blocker")
    IssueRelation.objects.create(
        workspace=env.ws, project=env.project, issue=blocked, related_issue=blocker, relation_type="blocked_by"
    )
    wait = _row(env, env.bot)["waiting"][0]
    assert wait["kind"] == "blocker" and wait["on"] == []
    assert wait["target"] == {"identifier": _code(blocker), "name": "Blocker"}
