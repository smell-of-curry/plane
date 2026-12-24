# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Regression coverage for proactive linked pull request reviews."""

import json
from uuid import uuid4

import pytest

from plane.db.models import (
    DEFAULT_STATES,
    Issue,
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
from plane.team.linked_reviews import KIND, allowed, perform, sweep
from plane.team.models import Agent, Job, Profile, Update
from plane.team.repository import RepositoryError
from plane.teamflow.models import FlowStep
from plane.teamqa.models import Review

pytestmark = [pytest.mark.contract, pytest.mark.django_db]

HEAD = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
NEXT = "cccccccccccccccccccccccccccccccccccccccc"
FORGE = "https://git.example"
PATCH = {"path": "src/app.py", "sha": "d" * 40, "patch": "@@\n-print(1)\n+print(2)\n", "truncated": False}


def _user(name, *, bot=False):
    token = uuid4().hex[:10]
    return User.objects.create(email=f"{token}@linked.test", username=token, display_name=name, is_bot=bot)


def _states(project):
    for state in DEFAULT_STATES:
        State.objects.create(project=project, **state)
    return {row.group: row for row in State.all_state_objects.filter(project=project)}


def _pr(number=7, head=HEAD, state="open"):
    return {
        "repo": "beh",
        "pr": number,
        "ref": head,
        "title": "Change spawn",
        "state": state,
        "draft": False,
        "files": [PATCH],
    }


@pytest.fixture(autouse=True)
def no_network(monkeypatch):
    def boom(*args, **kwargs):
        raise AssertionError("real network is disabled in linked review tests")

    monkeypatch.setattr("httpx.Client", boom)
    monkeypatch.setattr("plane.team.inference.httpx.Client", boom)
    monkeypatch.setattr("plane.team.repository.httpx.Client", boom)


@pytest.fixture
def env(workspace, create_user, monkeypatch, mock_celery, mock_redis):
    monkeypatch.setenv("TEAM_INFERENCE_ENABLED", "1")
    monkeypatch.setenv("TEAM_QA_FORGEJO_URL", FORGE)
    monkeypatch.setattr("plane.team.agents.enqueue", lambda *args, **kwargs: None)
    project = Project.objects.create(
        name="Linked", identifier="LNK", workspace=workspace, created_by=create_user, project_lead=create_user
    )
    ProjectMember.objects.create(project=project, member=create_user, workspace=workspace, role=20)
    states = _states(project)
    monkeypatch.setenv(
        "TEAM_QA_PROJECTS",
        json.dumps(
            {
                str(project.id): {
                    "owner": "team",
                    "repositories": {"beh": "behavior"},
                    "allowed_paths": {"beh": ["src"]},
                }
            }
        ),
    )
    bot = _user("Theo", bot=True)
    WorkspaceMember.objects.create(workspace=workspace, member=bot, role=15)
    ProjectMember.objects.create(project=project, member=bot, workspace=workspace, role=15)
    profile = Profile.objects.create(workspace=workspace, user=bot, role="reviewer", timezone="UTC")
    theo = Agent.objects.create(
        profile=profile,
        owner=create_user,
        role="reviewer",
        space="space",
        bot="theo",
        paused=False,
        permissions=["review"],
        concurrency=2,
        daily_limit=30,
    )
    theo.projects.add(project)
    issue = Issue.objects.create(
        name="Spawn grant", project=project, workspace=workspace, state=states["started"], created_by=create_user
    )
    IssueLink.objects.create(
        issue=issue,
        project=project,
        workspace=workspace,
        url=f"{FORGE}/team/behavior/pulls/7",
        title="behavior #7",
    )
    return {
        "workspace": workspace,
        "lead": create_user,
        "project": project,
        "states": states,
        "theo": theo,
        "issue": issue,
    }


def _read(monkeypatch, payload=None, error=False):
    payload = payload or _pr()

    def fake(project_id, action, authorize):
        assert authorize() is True
        if error:
            raise RepositoryError("The pull request is unavailable.")
        if callable(payload):
            return payload(action)
        return dict(payload, pr=action.get("pr", payload["pr"]))

    monkeypatch.setattr("plane.team.linked_reviews.repository.read_repository", fake)


def test_sweep_queues_open_linked_pr(env, monkeypatch):
    _read(monkeypatch)
    job = sweep(env["project"], env["theo"])
    assert job and job.kind == KIND and job.issue_id == env["issue"].id
    assert job.context == {
        "repo": "beh",
        "number": 7,
        "head": HEAD,
    }
    assert allowed(job) is True


def test_sweep_skips_registered_reviewer_closed_paused_and_inaccessible(env, monkeypatch):
    _read(monkeypatch)
    module = Module.objects.create(project=env["project"], name="Adopted", status="in-progress")
    ModuleIssue.objects.create(module=module, issue=env["issue"], project=env["project"])
    review = Issue.objects.create(
        name="Review", project=env["project"], workspace=env["workspace"], state=env["states"]["unstarted"]
    )
    ModuleIssue.objects.create(module=module, issue=review, project=env["project"])
    FlowStep.objects.create(issue=review, module=module, key="review", role="reviewer")
    assert sweep(env["project"], env["theo"]) is None

    FlowStep.objects.filter(issue=review).update(status="cancelled")
    env["issue"].state = env["states"]["completed"]
    env["issue"].save(update_fields=["state"])
    assert sweep(env["project"], env["theo"]) is None

    env["issue"].state = env["states"]["started"]
    env["issue"].save(update_fields=["state"])
    module.status = "paused"
    module.save(update_fields=["status"])
    assert sweep(env["project"], env["theo"]) is None

    module.status = "in-progress"
    module.save(update_fields=["status"])
    Review.objects.create(
        issue=env["issue"], project=env["project"], workspace=env["workspace"], paused=True
    )
    assert sweep(env["project"], env["theo"]) is None

    Review.objects.filter(pk=env["issue"].pk).update(paused=False)
    _read(monkeypatch, error=True)
    assert sweep(env["project"], env["theo"]) is None
    _read(monkeypatch, _pr(state="closed"))
    assert sweep(env["project"], env["theo"]) is None


def test_sweep_dedupes_head_and_rotates(env, monkeypatch):
    other = Issue.objects.create(
        name="Second card",
        project=env["project"],
        workspace=env["workspace"],
        state=env["states"]["started"],
        created_by=env["lead"],
    )
    IssueLink.objects.create(
        issue=other,
        project=env["project"],
        workspace=env["workspace"],
        url=f"{FORGE}/team/behavior/pulls/8",
        title="behavior #8",
    )
    _read(monkeypatch, lambda action: _pr(number=action["pr"]))
    first = sweep(env["project"], env["theo"])
    assert first.context["number"] == 7
    first.status = "completed"
    first.save(update_fields=["status"])
    second = sweep(env["project"], env["theo"])
    assert second.context["number"] == 8
    second.status = "completed"
    second.save(update_fields=["status"])
    Update.objects.create(
        project=env["project"],
        author=env["theo"].profile.user,
        item=env["issue"],
        kind="review",
        text=f"BEH #7 · {HEAD[:12]}\nAlready reviewed.",
    )
    Job.objects.filter(pk=first.pk).delete()
    again = sweep(env["project"], env["theo"])
    assert again is None or again.context["number"] != 7


def test_sweep_respects_budget_and_role(env, monkeypatch):
    _read(monkeypatch)
    env["theo"].daily_limit = 0
    env["theo"].save(update_fields=["daily_limit"])
    assert sweep(env["project"], env["theo"]) is None
    env["theo"].daily_limit = 30
    env["theo"].role = "engineer"
    env["theo"].permissions = ["work"]
    env["theo"].save(update_fields=["role", "permissions"])
    assert sweep(env["project"], env["theo"]) is None


def test_allowed_rejects_unlinked_and_wrong_kind(env, monkeypatch):
    _read(monkeypatch)
    job = sweep(env["project"], env["theo"])
    job.kind = "work"
    assert allowed(job) is False
    job.kind = KIND
    IssueLink.objects.filter(issue=env["issue"]).delete()
    assert allowed(job) is False


def test_perform_posts_theo_review_and_skips_stale(env, monkeypatch):
    heads = {"n": 0}

    def moving(project_id, action, authorize):
        heads["n"] += 1
        return _pr(head=HEAD if heads["n"] == 1 else NEXT)

    monkeypatch.setattr("plane.team.linked_reviews.repository.read_repository", moving)
    monkeypatch.setattr(
        "plane.team.linked_reviews.inference.decide",
        lambda job, data, turn: {"summary": "src/app.py changes spawn. Limit: tests not run."},
    )
    job = Job.objects.create(
        agent=env["theo"],
        key="linked_review:stale",
        kind=KIND,
        project=env["project"],
        issue=env["issue"],
        context={"repo": "beh", "number": 7, "head": HEAD, "url": f"{FORGE}/team/behavior/pulls/7"},
        status="running",
    )
    comments = IssueComment.objects.count()
    done, result = perform(job)
    assert done is True and result["outcome"] == "stale"
    assert Update.objects.filter(kind="review").count() == 0

    _read(monkeypatch)
    job.context = {"repo": "beh", "number": 7, "head": HEAD, "url": f"{FORGE}/team/behavior/pulls/7"}
    job.save(update_fields=["context"])
    done, result = perform(job)
    assert done is True and result["outcome"] == "review" and result["head"] == HEAD
    posted = Update.objects.get(pk=result["update"])
    assert posted.kind == "review"
    assert posted.author_id == env["theo"].profile.user_id
    assert posted.item_id == env["issue"].id
    assert posted.text.startswith(f"BEH #7 · {HEAD[:12]}")
    assert "src/app.py" in posted.text
    assert IssueComment.objects.count() == comments
    done, again = perform(job)
    assert again["update"] == result["update"]
    assert Update.objects.filter(kind="review").count() == 1


def test_perform_requires_summary(env, monkeypatch):
    from plane.team.inference import Invalid

    _read(monkeypatch)
    monkeypatch.setattr("plane.team.linked_reviews.inference.decide", lambda job, data, turn: {"text": "nope"})
    job = Job.objects.create(
        agent=env["theo"],
        key="linked_review:bad",
        kind=KIND,
        project=env["project"],
        issue=env["issue"],
        context={"repo": "beh", "number": 7, "head": HEAD, "url": f"{FORGE}/team/behavior/pulls/7"},
        status="running",
    )
    with pytest.raises(Invalid):
        perform(job)
    assert Update.objects.filter(kind="review").count() == 0
