# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Directory work query growth: agent profiles, QA rows, and reused index cards."""

from datetime import timedelta
from uuid import uuid4

import pytest
from django.db import connection
from django.test.utils import CaptureQueriesContext
from django.utils.timezone import now

from plane.db.models import (
    Issue,
    IssueAssignee,
    IssueRelation,
    Project,
    ProjectMember,
    State,
    User,
    WorkspaceMember,
)
from plane.team.feed import people
from plane.team.models import Agent, Job, Profile
from plane.team.work import add_directory_work
from plane.teamqa.models import Build, Review

pytestmark = [pytest.mark.unit, pytest.mark.django_db]


def _person(workspace, name, *, bot=False):
    username = uuid4().hex
    person = User.objects.create(username=username, email=f"{username}@example.test", display_name=name, is_bot=bot)
    WorkspaceMember.objects.create(workspace=workspace, member=person, role=15)
    return person


def _qa_agent(workspace, owner, project, name):
    bot = _person(workspace, name, bot=True)
    ProjectMember.objects.create(project=project, member=bot, role=15)
    profile = Profile.objects.create(workspace=workspace, user=bot)
    agent = Agent.objects.create(
        profile=profile,
        owner=owner,
        role="qa",
        bot=uuid4().hex,
        space=uuid4().hex,
        paused=False,
        permissions=["qa"],
    )
    agent.projects.add(project)
    return bot, agent


def _issue(project, name):
    state = State.objects.get(project=project, group="started")
    return Issue.objects.create(project=project, name=name, state=state)


def _review(workspace, project, issue):
    review = Review.objects.create(issue=issue, project=project, workspace=workspace, reason="Needs a build.")
    Build.objects.create(review=review, fingerprint="a" * 64, evidence={}, prepared_at=now())
    return review


def _directory_queries(workspace, viewer):
    directory = people(workspace.id, viewer.id)
    with CaptureQueriesContext(connection) as queries:
        add_directory_work(workspace.id, directory, viewer.id)
    return directory, queries


@pytest.fixture
def env(workspace, create_user, monkeypatch):
    monkeypatch.setenv("TEAM_INFERENCE_ENABLED", "1")
    project = Project.objects.create(workspace=workspace, name="TEAM", identifier="TEAM")
    ProjectMember.objects.create(project=project, member=create_user, role=15)
    State.objects.create(project=project, name="Doing", color="#663399", group="started")
    bot, agent = _qa_agent(workspace, create_user, project, "QA")
    issue = _issue(project, "Review me")
    IssueAssignee.objects.create(workspace=workspace, project=project, issue=issue, assignee=bot)
    _review(workspace, project, issue)
    return {"ws": workspace, "admin": create_user, "project": project, "bot": bot, "agent": agent, "issue": issue}


def test_query_count_stays_flat_as_qa_agents_grow(env):
    _, before = _directory_queries(env["ws"], env["admin"])
    for name in ("QA Two", "QA Three", "QA Four"):
        bot, _ = _qa_agent(env["ws"], env["admin"], env["project"], name)
        issue = _issue(env["project"], name)
        IssueAssignee.objects.create(workspace=env["ws"], project=env["project"], issue=issue, assignee=bot)
        _review(env["ws"], env["project"], issue)
    directory, after = _directory_queries(env["ws"], env["admin"])
    assert len(after) == len(before)
    qa_ids = {row["id"] for row in directory if row.get("agent_role") == "qa"}
    assert len(qa_ids) == 4
    for row in directory:
        if row["id"] in qa_ids:
            assert row["qa"]


def test_live_qa_job_status_survives_shared_job_scan(env):
    Job.objects.create(
        agent=env["agent"],
        key=uuid4().hex,
        kind="qa",
        project=env["project"],
        issue=env["issue"],
        status="running",
        due=now() + timedelta(minutes=5),
    )
    directory = people(env["ws"].id, env["admin"].id)
    add_directory_work(env["ws"].id, directory, env["admin"].id)
    row = next(person for person in directory if person["id"] == str(env["bot"].id))
    assert row["qa"][0]["status"] == "running"
    assert row["work"][0]["status"] == "running"


def test_wait_cards_reuse_work_cards_without_dropping_blockers(env):
    blocked = env["issue"]
    blocker = _issue(env["project"], "Blocker")
    IssueRelation.objects.create(
        workspace=env["ws"],
        project=env["project"],
        issue=blocked,
        related_issue=blocker,
        relation_type="blocked_by",
    )
    directory = people(env["ws"].id, env["admin"].id)
    add_directory_work(env["ws"].id, directory, env["admin"].id)
    row = next(person for person in directory if person["id"] == str(env["bot"].id))
    wait = next(item for item in row["waiting"] if item["kind"] == "blocker")
    assert wait["identifier"] == f"TEAM-{blocked.sequence_id}"
    assert wait["target"] == {"identifier": f"TEAM-{blocker.sequence_id}", "name": "Blocker"}
