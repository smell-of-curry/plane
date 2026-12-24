# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Contract coverage for idle engineer preparation: selection, limits, and scoped updates."""

from datetime import timedelta
from types import SimpleNamespace
from unittest.mock import patch
from uuid import uuid4

import pytest
from django.db import connection
from django.test.utils import CaptureQueriesContext
from django.utils import timezone

from plane.db.models import (
    DEFAULT_STATES,
    Issue,
    IssueAssignee,
    IssueComment,
    IssueLink,
    Module,
    ModuleIssue,
    Project,
    ProjectMember,
    State,
    User,
    WorkspaceMember,
)
from plane.team.models import Agent, Job, Message, Participant, Profile, Room, Update
from plane.team.preparation import _pick, allowed, perform, sweep
from plane.teamflow.models import FlowStep
from plane.teamqa.models import Review

pytestmark = [pytest.mark.contract, pytest.mark.django_db]

DETAIL = "Players cannot join after the hub restart. Reproduce on a fresh world and restore the previous session."
PLAN = "Reproduce the join failure on a fresh world, then restore the previous session and retest hub restart."
SECRET = "private-dm-must-not-enter-preparation"


def _user(name, *, bot=False):
    token = uuid4().hex[:10]
    return User.objects.create(email=f"{token}@prep.test", username=token, display_name=name, is_bot=bot)


def _member(workspace, project, user, role=15):
    WorkspaceMember.objects.get_or_create(workspace=workspace, member=user, defaults={"role": role})
    ProjectMember.objects.get_or_create(project=project, member=user, workspace=workspace, defaults={"role": role})
    return user


def _states(project):
    for state in DEFAULT_STATES:
        State.objects.create(project=project, **state)
    return {row.group: row for row in State.all_state_objects.filter(project=project)}


def _issue(project, name, group="unstarted", **kwargs):
    states = {row.group: row for row in State.all_state_objects.filter(project=project)}
    kwargs.setdefault("description_html", f"<p>{DETAIL}</p>")
    return Issue.objects.create(name=name, project=project, workspace=project.workspace, state=states[group], **kwargs)


def _agent(workspace, project, owner):
    user = _user("Manish", bot=True)
    _member(workspace, project, user)
    profile = Profile.objects.create(workspace=workspace, user=user, role="engineer", timezone="UTC")
    agent = Agent.objects.create(
        profile=profile,
        owner=owner,
        role="engineer",
        space="space",
        bot="eng-bot",
        paused=False,
        permissions=["work"],
        concurrency=2,
        daily_limit=30,
    )
    agent.projects.add(project)
    return agent


@pytest.fixture
def env(workspace, create_user, monkeypatch, mock_celery):
    monkeypatch.setenv("TEAM_INFERENCE_ENABLED", "1")
    owner = create_user
    WorkspaceMember.objects.get_or_create(workspace=workspace, member=owner, defaults={"role": 20})
    project = Project.objects.create(
        name="Prep", identifier="PREP", workspace=workspace, created_by=owner, project_lead=owner
    )
    ProjectMember.objects.create(project=project, member=owner, workspace=workspace, role=20)
    _states(project)
    engineer = _agent(workspace, project, owner)
    human = _member(workspace, project, _user("Lead"))
    return SimpleNamespace(workspace=workspace, project=project, owner=owner, engineer=engineer, human=human)


def _run(job):
    job.status = "running"
    job.attempts = 1
    job.save(update_fields=["status", "attempts"])
    return job


def test_sweep_enqueues_one_unassigned_bug_and_is_idempotent(env):
    older = _issue(env.project, "Old crash", priority="low")
    Issue.objects.filter(pk=older.pk).update(updated_at=timezone.now() - timedelta(days=2))
    chosen = _issue(env.project, "Hub join bug", priority="urgent")
    _issue(env.project, "Assigned work", priority="urgent")
    IssueAssignee.objects.create(
        issue=Issue.objects.get(name="Assigned work"),
        assignee=env.human,
        project=env.project,
        workspace=env.workspace,
    )
    first = sweep(env.project, env.engineer)
    second = sweep(env.project, env.engineer)
    assert first and first.kind == "preparation" and first.issue_id == chosen.id
    assert second.id == first.id
    assert Job.objects.filter(kind="preparation").count() == 1


def test_sweep_skips_when_disabled_busy_or_not_engineer(env, monkeypatch):
    _issue(env.project, "Hub join bug")
    monkeypatch.delenv("TEAM_INFERENCE_ENABLED", raising=False)
    monkeypatch.delenv("TEAM_INFERENCE_URL", raising=False)
    monkeypatch.delenv("TEAM_INFERENCE_SECRET", raising=False)
    assert sweep(env.project, env.engineer) is None
    monkeypatch.setenv("TEAM_INFERENCE_ENABLED", "1")
    env.engineer.paused = True
    env.engineer.save(update_fields=["paused"])
    assert sweep(env.project, env.engineer) is None
    env.engineer.paused = False
    env.engineer.permissions = ["chat"]
    env.engineer.save(update_fields=["paused", "permissions"])
    assert sweep(env.project, env.engineer) is None
    env.engineer.permissions = ["work"]
    env.engineer.save(update_fields=["permissions"])
    Job.objects.create(agent=env.engineer, key="run:busy", kind="work", project=env.project, status="running")
    assert sweep(env.project, env.engineer) is None


def test_selection_excludes_placeholders_workflow_qa_prs_and_thin_cards(env):
    keep = _issue(env.project, "Implement paper plane controls", group="started")
    _issue(env.project, "Coding")
    _issue(env.project, "Review")
    _issue(env.project, "Thin bug", description_html="<p>short</p>")
    triage = State.all_state_objects.filter(project=env.project, group="triage").first()
    if triage:
        Issue.objects.create(
            name="Triage bug",
            project=env.project,
            workspace=env.workspace,
            state=triage,
            description_html=f"<p>{DETAIL}</p>",
        )
    flow = _issue(env.project, "Workflow coding card")
    module = Module.objects.create(name="Flight", project=env.project, workspace=env.workspace, status="in-progress")
    ModuleIssue.objects.create(module=module, issue=flow, project=env.project, workspace=env.workspace)
    FlowStep.objects.create(issue=flow, module=module, key="coding", role="engineer")
    review = _issue(env.project, "Needs review later")
    Review.objects.create(issue=review, project=env.project, workspace=env.workspace)
    linked = _issue(env.project, "Already has a draft")
    IssueLink.objects.create(
        issue=linked, project=env.project, workspace=env.workspace, url="https://git.example.test/team/beh/pulls/4"
    )
    job = sweep(env.project, env.engineer)
    assert job and job.issue_id == keep.id


def test_perform_posts_scoped_update_without_dm_assignment_or_brief(env):
    issue = _issue(env.project, "Hub join bug")
    room = Room.objects.create(
        workspace=env.workspace,
        project=env.project,
        creator=env.human,
        kind="direct",
        identity="direct:prep",
        purpose="work",
    )
    Participant.objects.create(room=room, user=env.human)
    Participant.objects.create(room=room, user=env.engineer.profile.user)
    Message.objects.create(room=room, author=env.human, text=SECRET)
    job = _run(sweep(env.project, env.engineer))
    captured = {}

    def decide(current, data, turn):
        captured["data"] = data
        captured["turn"] = turn
        return {"summary": PLAN}

    with patch("plane.team.preparation.inference.decide", side_effect=decide):
        complete, result = perform(job)
        again = perform(job)
    assert complete is True
    assert result["summary"] == PLAN
    assert captured["turn"] == 0
    assert SECRET not in str(captured["data"])
    assert captured["data"]["item"]["identifier"].startswith("PREP-")
    assert captured["data"]["item"]["description"]
    posts = list(Update.objects.filter(project=env.project, kind="preparation"))
    assert len(posts) == 1
    assert posts[0].item_id == issue.id
    assert posts[0].author_id == env.engineer.profile.user_id
    assert PLAN in posts[0].text
    assert again[1]["update"] == result["update"]
    assert not IssueAssignee.objects.filter(issue=issue).exists()
    assert not Message.objects.filter(author=env.engineer.profile.user).exists()
    from plane.teamflow.models import Brief

    assert not Brief.objects.filter(issue=issue).exists()


def test_allowed_requires_current_permissions_and_unchanged_card(env):
    issue = _issue(env.project, "Hub join bug")
    job = sweep(env.project, env.engineer)
    job.status = "running"
    job.attempts = 1
    job.save(update_fields=["status", "attempts"])
    assert allowed(job) is True
    env.engineer.permissions = ["chat"]
    env.engineer.save(update_fields=["permissions"])
    assert allowed(job) is False
    env.engineer.permissions = ["work"]
    env.engineer.save(update_fields=["permissions"])
    issue.description_html = f"<p>{DETAIL} Also record the hub log line.</p>"
    issue.save()
    assert allowed(job) is False


def test_daily_limit_and_item_change_dedup(env):
    cards = [_issue(env.project, f"Hub join bug {n}", priority="high") for n in range(5)]
    created = []
    for card in cards:
        job = sweep(env.project, env.engineer)
        if not job:
            break
        created.append(job)
        job.status = "completed"
        job.save(update_fields=["status"])
        Update.objects.create(
            project=env.project,
            author=env.engineer.profile.user,
            item_id=job.issue_id,
            kind="preparation",
            text="done",
        )
    assert len(created) == 4
    assert sweep(env.project, env.engineer) is None
    Job.objects.filter(kind="preparation").update(created_at=timezone.now() - timedelta(days=2))
    Update.objects.filter(kind="preparation").update(created_at=timezone.now() - timedelta(days=2))
    changed = Issue.objects.get(pk=created[0].issue_id)
    changed.description_html = f"<p>{DETAIL} The hub log now includes a timeout.</p>"
    changed.save()
    nxt = sweep(env.project, env.engineer)
    assert nxt and nxt.issue_id == changed.id
    assert nxt.id != created[0].id


def test_private_project_and_stale_comment_are_ignored(env, monkeypatch):
    issue = _issue(env.project, "Hub join bug")
    IssueComment.objects.create(
        issue=issue,
        project=env.project,
        workspace=env.workspace,
        comment_html="<p>Internal repro on a fresh world after hub restart.</p>",
        actor=env.human,
        access="INTERNAL",
    )
    monkeypatch.setenv("TEAM_PRIVATE_PROJECTS", str(env.project.id))
    assert sweep(env.project, env.engineer) is None
    monkeypatch.delenv("TEAM_PRIVATE_PROJECTS")
    job = _run(sweep(env.project, env.engineer))
    captured = {}

    def decide(current, data, turn):
        captured["data"] = data
        return {"summary": PLAN}

    with patch("plane.team.preparation.inference.decide", side_effect=decide):
        perform(job)
    blob = str(captured["data"])
    assert "Internal repro" in blob
    assert SECRET not in blob


def test_paused_and_archived_modules_are_not_selected(env):
    keep = _issue(env.project, "Hub join bug", priority="high")
    paused_card = _issue(env.project, "Paused module crash", priority="urgent")
    archived_card = _issue(env.project, "Archived module crash", priority="urgent")
    paused = Module.objects.create(name="Hold", project=env.project, workspace=env.workspace, status="paused")
    archived = Module.objects.create(
        name="Old flight", project=env.project, workspace=env.workspace, status="in-progress"
    )
    Module.objects.filter(pk=archived.pk).update(archived_at=timezone.now())
    ModuleIssue.objects.create(module=paused, issue=paused_card, project=env.project, workspace=env.workspace)
    ModuleIssue.objects.create(module=archived, issue=archived_card, project=env.project, workspace=env.workspace)
    job = sweep(env.project, env.engineer)
    assert job and job.issue_id == keep.id
    job.status = "running"
    job.attempts = 1
    job.save(update_fields=["status", "attempts"])
    assert allowed(job) is True
    held = Module.objects.create(name="Freeze", project=env.project, workspace=env.workspace, status="paused")
    ModuleIssue.objects.create(module=held, issue=keep, project=env.project, workspace=env.workspace)
    assert allowed(job) is False


def test_completed_job_clears_context_but_stable_key_still_dedupes(env):
    issue = _issue(env.project, "Hub join bug")
    job = sweep(env.project, env.engineer)
    assert job and job.issue_id == issue.id
    token = job.context["change"]
    assert job.key == f"preparation:{env.project.id}:{issue.id}:{token}"
    job.status = "completed"
    job.context = {}
    job.save(update_fields=["status", "context"])
    Update.objects.create(
        project=env.project,
        author=env.engineer.profile.user,
        item=issue,
        kind="preparation",
        text="done",
    )
    assert sweep(env.project, env.engineer) is None
    assert Job.objects.filter(kind="preparation").count() == 1
    issue.description_html = f"<p>{DETAIL} The hub log now includes a timeout.</p>"
    issue.save()
    nxt = sweep(env.project, env.engineer)
    assert nxt and nxt.id != job.id and nxt.issue_id == issue.id
    assert nxt.key != job.key
    assert nxt.context.get("change")


def test_external_comments_stay_out_of_preparation_payload(env):
    issue = _issue(env.project, "Hub join bug")
    IssueComment.objects.create(
        issue=issue,
        project=env.project,
        workspace=env.workspace,
        comment_html="<p>INTERNAL visible repro after hub restart on a fresh world.</p>",
        actor=env.human,
        access="INTERNAL",
    )
    IssueComment.objects.create(
        issue=issue,
        project=env.project,
        workspace=env.workspace,
        comment_html=f"<p>{SECRET} external thread</p>",
        actor=env.human,
        access="EXTERNAL",
    )
    job = _run(sweep(env.project, env.engineer))
    captured = {}

    def decide(current, data, turn):
        captured["data"] = data
        return {"summary": PLAN}

    with patch("plane.team.preparation.inference.decide", side_effect=decide):
        perform(job)
    blob = str(captured["data"])
    assert "INTERNAL visible repro" in blob
    assert SECRET not in blob


def test_pick_query_count_stays_flat_as_open_cards_grow(env):
    _issue(env.project, "Hub join bug 0")
    _issue(env.project, "Hub join bug 1")
    with CaptureQueriesContext(connection) as first:
        chosen = _pick(env.project)
    assert chosen
    for n in range(2, 18):
        card = _issue(env.project, f"Hub join bug {n}", description_html="<p>short</p>")
        IssueComment.objects.create(
            issue=card,
            project=env.project,
            workspace=env.workspace,
            comment_html=f"<p>{DETAIL}</p>",
            actor=env.human,
            access="INTERNAL",
        )
    with CaptureQueriesContext(connection) as grown:
        again = _pick(env.project)
    assert again
    assert len(grown.captured_queries) <= len(first.captured_queries) + 2
    assert len(grown.captured_queries) < 30
