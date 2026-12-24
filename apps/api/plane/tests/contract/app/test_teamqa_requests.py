# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

import json
from datetime import timedelta
from unittest.mock import patch

import pytest
from django.utils import timezone

from plane.db.models import Issue, IssueAssignee, ModuleIssue, ProjectMember, User, WorkspaceMember
from plane.team.models import Agent, Profile, Request
from plane.teamqa.models import Build, Record, Review
from plane.teamqa.notices import coordinate
from plane.teamqa.service import enroll, refresh
from plane.tests.contract.app.test_teamqa import member, post, qa  # noqa: F401

pytestmark = [pytest.mark.contract, pytest.mark.django_db]


def _question_build(qa, monkeypatch):
    enroll(qa.issue, explicit=True)
    build = refresh(qa.issue.pk)
    now = timezone.now()
    Build.objects.filter(pk=build.pk).update(prepared_at=now, questions="Which client should QA use?")
    Review.objects.filter(pk=qa.issue.pk).update(checked_at=now)
    monkeypatch.setenv(
        "TEAM_QA_PROJECTS",
        json.dumps({str(qa.project.pk): {"owner": "team", "repositories": {"beh": "engine", "res": "assets"}, "notifications": True}}),
    )
    return build


def test_question_request_failure_falls_back_to_project_lead_alert(qa, monkeypatch):
    build = _question_build(qa, monkeypatch)
    qa.project.project_lead = qa.actor
    qa.project.save()
    # Import the request module before patching its dependency. Otherwise
    # its module-level reference retains the mock in a standalone test run.
    with (
        patch("plane.teamqa.lead_request.ask_lead", return_value=False),
        patch("plane.team.agents.agent_for", return_value=qa.actor),
        patch("plane.teamqa.notices._once") as once,
    ):
        coordinate(build.pk)
    once.assert_called_once()
    assert once.call_args.args[1] == "questions"


def test_question_request_does_not_run_for_stale_build(qa, monkeypatch):
    build = _question_build(qa, monkeypatch)
    Review.objects.filter(pk=qa.issue.pk).update(checked_at=timezone.now() - timedelta(minutes=6))
    with patch("plane.teamqa.lead_request.ask_lead") as ask_lead:
        coordinate(build.pk)
    ask_lead.assert_not_called()


def _coordinator(qa, build, monkeypatch):
    monkeypatch.setenv("TEAM_INFERENCE_ENABLED", "1")
    bot = User.objects.create(username="coordinator", email="coordinator@example.invalid", is_bot=True)
    WorkspaceMember.objects.create(workspace=qa.workspace, member=bot, role=15)
    WorkspaceMember.objects.filter(workspace=qa.workspace, member=qa.actor).update(role=20)
    ProjectMember.objects.create(project=qa.project, member=bot, role=15)
    profile = Profile.objects.create(workspace=qa.workspace, user=bot)
    agent = Agent.objects.create(
        profile=profile, owner=qa.actor, role="qa", bot="coordinator", space="qa",
        permissions=["qa", "coordinate"], paused=False,
    )
    agent.projects.add(qa.project)
    Record.objects.create(build=build, actor=bot, action="prepared", details={"valid": True})
    return bot


@pytest.mark.parametrize("responded", [True, False])
def test_planner_routing_is_idempotent_and_explicit_answer_closes_request(qa, monkeypatch, settings, responded):
    settings.WEB_URL = "https://plane.example"
    settings.SINGLE_WORKSPACE_SLUG = qa.workspace.slug
    build = _question_build(qa, monkeypatch)
    bot = _coordinator(qa, build, monkeypatch)
    planner, client = member(qa, role=20)
    plan = Issue.objects.create(project=qa.project, name="Planning", state=qa.code.state)
    ModuleIssue.objects.create(project=qa.project, issue=plan, module=qa.module)
    IssueAssignee.objects.create(project=qa.project, workspace=qa.workspace, issue=plan, assignee=planner)
    qa.project.project_lead = qa.actor
    qa.project.save()
    coordinate(build.pk)
    question = Request.objects.get(issue=qa.issue)
    assert question.recipient == planner and question.message.author == bot
    assert f"https://plane.example/browse/PRJ-{qa.issue.sequence_id}/#qa" in question.message.text
    assert "Which client should QA use?" in question.message.text
    if responded:
        question.resolved_at = timezone.now()
        question.answer = "I need more time."
        question.save()
    qa.module.lead = qa.actor
    qa.module.save()
    coordinate(build.pk)
    assert Request.objects.filter(issue=qa.issue).count() == 1
    record = build.records.get(action="Asked project lead")
    shown = client.get(qa.path).data["build"]
    assert shown["lead_asked_at"] == record.at
    sent = next(row for row in shown["records"] if row["action"] == "Asked project lead")
    assert not {"request_id", "question_digest"}.intersection(sent["details"])
    assert str(question.id) not in str(shown) and "I need more time." not in str(shown)
    build.refresh_from_db()
    assert build.questions
    post(qa, "clarify", {"build_id": str(build.pk), "answer": "Use retail."}, client=client)
    question.refresh_from_db()
    assert question.resolved_at
    assert question.answer == ("I need more time." if responded else "Use retail.")
    assert client.get(qa.path).data["build"]["lead_asked_at"] is None


def test_replacing_the_question_removes_an_earlier_contact_time(qa, monkeypatch):
    build = _question_build(qa, monkeypatch)
    _coordinator(qa, build, monkeypatch)
    qa.module.lead = qa.actor
    qa.module.save()
    coordinate(build.pk)
    assert qa.client.get(qa.path).data["build"]["lead_asked_at"]
    Build.objects.filter(pk=build.pk).update(questions="Which devices should QA use?")
    assert qa.client.get(qa.path).data["build"]["lead_asked_at"] is None


def test_paused_module_and_revoked_permissions_do_not_start_requests(qa, monkeypatch):
    build = _question_build(qa, monkeypatch)
    _coordinator(qa, build, monkeypatch)
    qa.module.lead = qa.actor
    qa.module.status = "paused"
    qa.module.save()
    coordinate(build.pk)
    qa.module.status = "in-progress"
    qa.module.save()
    ProjectMember.objects.filter(project=qa.project, member=qa.actor).update(is_active=False)
    coordinate(build.pk)
    assert not Request.objects.filter(issue=qa.issue).exists()
