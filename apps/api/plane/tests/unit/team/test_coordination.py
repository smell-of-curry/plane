# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Regression coverage for project-scoped manager and asset coordination."""

import json
from datetime import timedelta
from uuid import uuid4

import pytest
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
from plane.team.coordination import assets, brief, census, shared_summary, sweep
from plane.team.models import Agent, Alert, Message, Participant, Profile, Request, Room, Update
from plane.teamflow.models import Application, Brief, FlowStep
from plane.teamqa.models import Build, Check, Review

pytestmark = [pytest.mark.unit, pytest.mark.django_db]

SECRET = "private-dm-body-must-not-leak"
ANSWER = "private-answer-must-not-leak"
EMAIL_MARK = "@coord.test"


def _user(name, *, bot=False):
    token = uuid4().hex[:10]
    return User.objects.create(
        email=f"{token}{EMAIL_MARK}",
        username=token,
        display_name=name,
        is_bot=bot,
    )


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


def _agent(workspace, project, owner, role):
    user = _user(role.title(), bot=True)
    _member(workspace, project, user)
    profile = Profile.objects.create(workspace=workspace, user=user, timezone="UTC")
    agent = Agent.objects.create(
        profile=profile, owner=owner, role=role, space="space", bot=role, paused=False, permissions=["coordinate"]
    )
    agent.projects.add(project)
    return agent


def _adopt(project, module, issue, key, *, independent=False, status="idle"):
    return FlowStep.objects.create(issue=issue, module=module, key=key, independent=independent, status=status)


@pytest.fixture
def env(workspace, create_user, monkeypatch):
    monkeypatch.setenv("TEAM_QA_PROJECTS", "{}")
    project = Project.objects.create(
        name="Coord", identifier="CRD", workspace=workspace, created_by=create_user, project_lead=create_user
    )
    ProjectMember.objects.create(project=project, member=create_user, workspace=workspace, role=20)
    _states(project)
    teammate = _member(workspace, project, _user("Teammate"))
    guest = _user("Guest")
    WorkspaceMember.objects.create(workspace=workspace, member=guest, role=5)
    outsider = _user("Outsider")
    WorkspaceMember.objects.create(workspace=workspace, member=outsider, role=15)
    other = Project.objects.create(name="Other", identifier="OTH", workspace=workspace, created_by=create_user)
    ProjectMember.objects.create(project=other, member=create_user, workspace=workspace, role=20)
    _states(other)
    hidden = Project.objects.create(name="Hidden", identifier="HID", workspace=workspace, created_by=create_user)
    _states(hidden)
    Profile.objects.create(workspace=workspace, user=create_user, timezone="UTC")
    Profile.objects.create(workspace=workspace, user=teammate, timezone="UTC")
    manager = _agent(workspace, project, create_user, "manager")
    artist_bot = _agent(workspace, project, create_user, "asset")
    return {
        "workspace": workspace,
        "lead": create_user,
        "teammate": teammate,
        "guest": guest,
        "outsider": outsider,
        "project": project,
        "other": other,
        "hidden": hidden,
        "manager": manager,
        "asset": artist_bot,
    }


def _blob(payload):
    return json.dumps(payload, default=str)


def test_brief_fails_closed_without_membership(env):
    issue = _issue(env["project"], "Visible")
    assert brief(env["project"].id, env["lead"].id)["issues"][0]["id"] == str(issue.id)
    assert brief(env["project"].id, env["guest"].id) is None
    assert brief(env["project"].id, env["outsider"].id) is None
    assert brief(env["hidden"].id, env["lead"].id) is None
    assert brief("bad", env["lead"].id) is None
    ProjectMember.objects.filter(project=env["project"], member=env["teammate"]).update(is_active=False)
    assert brief(env["project"].id, env["teammate"].id) is None


def test_brief_scopes_live_issues_and_hides_private_fields(env):
    live = _issue(env["project"], "Live card")
    draft = _issue(env["project"], "Draft card", is_draft=True)
    triage = _issue(env["project"], "Triage card", group="triage")
    gone = _issue(env["project"], "Deleted card")
    Issue.objects.filter(pk=gone.id).update(deleted_at=timezone.now())
    foreign = _issue(env["other"], "Other card")
    IssueAssignee.objects.create(
        issue=live, assignee=env["teammate"], project=env["project"], workspace=env["workspace"]
    )
    room = Room.objects.create(workspace=env["workspace"], project=env["project"], kind="direct", identity="dm-secret")
    Participant.objects.create(room=room, user=env["lead"])
    Participant.objects.create(room=room, user=env["teammate"])
    message = Message.objects.create(room=room, author=env["lead"], text=SECRET, item=live)
    Request.objects.create(message=message, recipient=env["teammate"], issue=live, kind="question", answer=ANSWER)
    payload = brief(env["project"].id, env["lead"].id)
    ids = {row["id"] for row in payload["issues"]}
    assert str(live.id) in ids
    assert str(draft.id) not in ids
    assert str(triage.id) not in ids
    assert str(gone.id) not in ids
    assert str(foreign.id) not in ids
    blob = _blob(payload)
    assert SECRET not in blob
    assert ANSWER not in blob
    assert EMAIL_MARK not in blob
    assert env["teammate"].email not in blob


def test_brief_aggregates_stall_owners_briefs_deps_qa_assets_completed(env):
    module = Module.objects.create(project=env["project"], name="Feature", status="in-progress", lead=env["lead"])
    Application.objects.create(module=module, project=env["project"], payload_hash="a" * 64, template="feature")
    planning = _issue(env["project"], "Planning")
    assets_card = _issue(env["project"], "Assets")
    coding = _issue(env["project"], "Coding")
    review = _issue(env["project"], "Review")
    done = _issue(env["project"], "Shipped", group="completed")
    for issue in (planning, assets_card, coding, review, done):
        ModuleIssue.objects.create(project=env["project"], issue=issue, module=module)
    _adopt(env["project"], module, planning, "planning", independent=True)
    _adopt(env["project"], module, assets_card, "assets")
    _adopt(env["project"], module, coding, "coding")
    _adopt(env["project"], module, review, "review")
    IssueAssignee.objects.create(
        issue=coding, assignee=env["teammate"], project=env["project"], workspace=env["workspace"]
    )
    Brief.objects.create(
        issue=planning, project_id=env["project"].id, workspace_id=env["workspace"].id, outcome="", acceptance=""
    )
    Issue.objects.filter(pk=coding.id).update(updated_at=timezone.now() - timedelta(days=4))
    blocker = _issue(env["project"], "Need art")
    IssueRelation.objects.create(
        issue=coding,
        related_issue=blocker,
        relation_type="blocked_by",
        project=env["project"],
        workspace=env["workspace"],
    )
    Review.objects.create(
        issue=review, project=env["project"], workspace=env["workspace"], reason="Waiting for the first preview check."
    )
    room = Room.objects.create(workspace=env["workspace"], project=env["project"], kind="direct", identity="work-asset")
    message = Message.objects.create(room=room, author=env["manager"].profile.user, text=SECRET, item=assets_card)
    Request.objects.create(message=message, recipient=env["teammate"], issue=assets_card, kind="asset")
    payload = brief(env["project"].id, env["lead"].id)
    assert str(coding.id) in {row["id"] for row in payload["stalled"]}
    assert str(planning.id) in {row["id"] for row in payload["missing_owners"]}
    assert str(planning.id) in {row["id"] for row in payload["missing_briefs"]}
    assert str(coding.id) in {row["id"] for row in payload["missing_dependencies"]}
    assert str(assets_card.id) in {row["id"] for row in payload["missing_dependencies"]}
    assert str(review.id) in {row["id"] for row in payload["qa_gaps"]}
    assert str(done.id) in {row["id"] for row in payload["completed"]}
    owners = {row["owner_id"]: row for row in payload["assets"]}
    assert str(env["teammate"].id) in owners
    assert any(need["kind"] == "request" for need in owners[str(env["teammate"].id)]["needs"])
    packed = assets(env["project"].id, env["lead"].id)
    assert packed["assets"] == payload["assets"]
    assert SECRET not in _blob(payload)


def test_census_is_admin_only_and_does_not_adopt(env):
    module = Module.objects.create(project=env["project"], name="Legacy", status="in-progress")
    coding = _issue(env["project"], "Coding")
    twin = _issue(env["project"], "Coding")
    ModuleIssue.objects.create(project=env["project"], issue=coding, module=module)
    ModuleIssue.objects.create(project=env["project"], issue=twin, module=module)
    before = FlowStep.objects.count()
    assert census(env["project"].id, env["teammate"].id) is None
    assert census(env["project"].id, env["manager"].profile.user_id) is None
    payload = census(env["project"].id, env["lead"].id)
    names = {row["id"] for row in payload["legacy"]}
    assert str(coding.id) in names and str(twin.id) in names
    assert all(row["ambiguous"] for row in payload["legacy"])
    assert payload["adopted"] is False
    assert FlowStep.objects.count() == before
    assert Application.objects.count() == 0


def test_sweep_requires_coordinate_flag_and_adopted_steps(env, monkeypatch):
    module = Module.objects.create(project=env["project"], name="Live", status="in-progress", lead=env["lead"])
    adopted = _issue(env["project"], "Coding")
    legacy = _issue(env["project"], "Coding")
    ModuleIssue.objects.create(project=env["project"], issue=adopted, module=module)
    ModuleIssue.objects.create(project=env["project"], issue=legacy, module=module)
    _adopt(env["project"], module, adopted, "coding", independent=True)
    room = Room.objects.create(workspace=env["workspace"], project=env["project"], kind="direct", identity="work-1")
    adopted_msg = Message.objects.create(room=room, author=env["manager"].profile.user, text=SECRET, item=adopted)
    legacy_msg = Message.objects.create(room=room, author=env["manager"].profile.user, text=SECRET, item=legacy)
    adopted_req = Request.objects.create(message=adopted_msg, recipient=env["teammate"], issue=adopted, kind="question")
    Request.objects.create(message=legacy_msg, recipient=env["teammate"], issue=legacy, kind="question")
    Request.objects.filter(pk=adopted_req.pk).update(created_at=timezone.now() - timedelta(days=10))
    assert sweep() == 0
    assert Update.objects.filter(kind="digest").count() == 0
    monkeypatch.setenv("TEAM_QA_PROJECTS", json.dumps({str(env["project"].id): {"coordinate": True}}))
    assert sweep() == 1
    assert Update.objects.filter(project=env["project"], kind="digest").count() == 1
    assert sweep() == 1
    assert Update.objects.filter(project=env["project"], kind="digest").count() == 1
    keys = set(Alert.objects.values_list("key", flat=True))
    assert f"coord:request:{adopted_req.id}:day1" in keys
    assert f"coord:request:{adopted_req.id}:day2" in keys
    assert not any(str(legacy.id) in (alert.text or "") for alert in Alert.objects.all())
    assert SECRET not in "".join(Alert.objects.values_list("text", flat=True))
    digest = Update.objects.get(kind="digest")
    assert SECRET not in digest.text
    assert EMAIL_MARK not in digest.text


def test_sweep_honors_pause_takeover_and_skips_bots(env, monkeypatch):
    monkeypatch.setenv("TEAM_QA_PROJECTS", json.dumps({str(env["project"].id): {"coordinate": True}}))
    module = Module.objects.create(project=env["project"], name="Live", status="in-progress", lead=env["lead"])
    paused = _issue(env["project"], "Paused card")
    manual = _issue(env["project"], "Manual card")
    bot_card = _issue(env["project"], "Bot card")
    for issue, key, status in (
        (paused, "coding", "paused"),
        (manual, "review", "manual"),
        (bot_card, "assets", "idle"),
    ):
        ModuleIssue.objects.create(project=env["project"], issue=issue, module=module)
        _adopt(env["project"], module, issue, key, independent=True, status=status)
    room = Room.objects.create(workspace=env["workspace"], project=env["project"], kind="direct", identity="work-2")
    bot = env["manager"].profile.user
    for issue, recipient in ((paused, env["teammate"]), (manual, env["teammate"]), (bot_card, bot)):
        message = Message.objects.create(room=room, author=bot, text="ask", item=issue)
        row = Request.objects.create(message=message, recipient=recipient, issue=issue, kind="question")
        Request.objects.filter(pk=row.pk).update(created_at=timezone.now() - timedelta(days=10))
    env["manager"].paused = True
    env["manager"].save(update_fields=["paused"])
    env["asset"].paused = True
    env["asset"].save(update_fields=["paused"])
    assert sweep() == 0
    env["manager"].paused = False
    env["manager"].save(update_fields=["paused"])
    sweep()
    assert Alert.objects.count() == 0
    Module.objects.filter(pk=module.pk).update(status="paused")
    FlowStep.objects.filter(issue=paused).update(status="idle")
    sweep()
    assert Alert.objects.filter(key__startswith="coord:request:").count() == 0


def test_shared_summary_overlap_and_private_exclusion(env, monkeypatch):
    shared = _issue(env["project"], "Shared work")
    IssueAssignee.objects.create(
        issue=shared, assignee=env["teammate"], project=env["project"], workspace=env["workspace"]
    )
    foreign = _issue(env["other"], "Other work")
    IssueAssignee.objects.create(issue=foreign, assignee=env["lead"], project=env["other"], workspace=env["workspace"])
    room = Room.objects.create(workspace=env["workspace"], kind="direct", identity="dm-sum")
    Message.objects.create(room=room, author=env["teammate"], text=SECRET)
    payload = shared_summary(env["workspace"].id, env["manager"].profile.user_id, env["teammate"].id)
    assert payload["projects"] == [str(env["project"].id)]
    assert str(shared.id) in {row["id"] for row in payload["work"]}
    assert str(foreign.id) not in {row["id"] for row in payload["work"]}
    assert SECRET not in _blob(payload)
    assert EMAIL_MARK not in _blob(payload)
    assert shared_summary(env["workspace"].id, env["manager"].profile.user_id, env["outsider"].id) is None
    assert shared_summary(env["workspace"].id, env["manager"].profile.user_id, env["guest"].id) is None
    monkeypatch.setenv("TEAM_PRIVATE_PROJECTS", str(env["project"].id))
    assert shared_summary(env["workspace"].id, env["manager"].profile.user_id, env["teammate"].id) is None
    scoped = shared_summary(
        env["workspace"].id, env["manager"].profile.user_id, env["teammate"].id, project_id=env["other"].id
    )
    assert scoped is None


def test_shared_summary_matches_only_the_named_shared_project(env, monkeypatch):
    ws, agent, member = env["workspace"], env["manager"], env["teammate"]
    active, other = env["project"], env["other"]
    active.name = "Server Updates"
    active.save(update_fields=["name"])
    other.name = "Server"
    other.save(update_fields=["name"])
    _member(ws, other, agent.profile.user)
    _member(ws, other, member)
    agent.projects.add(other)
    for project in (active, other):
        issue = _issue(project, "Planning")
        IssueAssignee.objects.create(issue=issue, assignee=member, project=project, workspace=ws)
        Update.objects.create(project=project, author_id=agent.profile.user_id, kind="digest", text=project.identifier)
    _issue(active, "Coding")
    args = (ws.id, agent.profile.user_id, member.id)
    assert len(shared_summary(*args, query="What have I been assigned?")["projects"]) == 2
    for question in ("Help me with SERVER  updates.", "Who owns CRD-2?", "What's next in CRD?"):
        result = shared_summary(*args, query=question)
        assert result["projects"] == [str(active.id)]
        assert result["project_details"][0]["open"] == 2
        assert result["project_details"][0]["missing_owners"] == 1
        assert result["project_details"][0]["name"] == "Server Updates"
        assert result["work"][0]["owners"][0]["id"] == str(member.id)
        assert str(other.id) not in _blob(result)
        assert "OTH" not in _blob(result)
    assert len(shared_summary(*args, query="CRD and OTH")["projects"]) == 2
    monkeypatch.setenv("TEAM_PRIVATE_PROJECTS", str(other.id))
    assert str(other.id) not in _blob(shared_summary(*args, query="OTH-1"))


def test_brief_counts_projects_larger_than_two_hundred_items(env, django_assert_max_num_queries):
    project = env["project"]
    state = State.all_state_objects.get(project=project, group="unstarted")
    Issue.objects.bulk_create(
        [
            Issue(name=f"Open {i}", state=state, sequence_id=i, workspace=env["workspace"], project=project)
            for i in range(1, 222)
        ]
    )
    with django_assert_max_num_queries(25):
        result = brief(project.id, env["lead"].id)
    assert len(result["issues"]) == len(result["missing_owners"]) == 221
    assert result["issues"][-1]["identifier"] == "CRD-221"


def test_qa_gap_open_checks(env):
    module = Module.objects.create(project=env["project"], name="QA", status="in-progress")
    review_issue = _issue(env["project"], "Review")
    ModuleIssue.objects.create(project=env["project"], issue=review_issue, module=module)
    _adopt(env["project"], module, review_issue, "review", independent=True)
    review = Review.objects.create(issue=review_issue, project=env["project"], workspace=env["workspace"], reason="")
    build = Build.objects.create(review=review, fingerprint="f" * 64, evidence={"prs": []})
    Check.objects.create(build=build, spec={"platform": "Any", "players": 1}, signature="s" * 64, status="failed")
    payload = brief(env["project"].id, env["lead"].id)
    gap = next(row for row in payload["qa_gaps"] if row["id"] == str(review_issue.id))
    assert "open checks" in gap["reasons"]


def test_pinned_review_without_template_counts_open_qa(env):
    project = env["project"]
    issue = _issue(project, "Release review", group="started")
    review = Review.objects.create(issue=issue, project=project, workspace=env["workspace"], reason="")
    build = Build.objects.create(review=review, fingerprint="e" * 64, evidence={})
    Check.objects.create(build=build, spec={"platform": "PC"}, signature="d" * 64, status="untested")
    gaps = brief(project.id, env["lead"].id)["qa_gaps"]
    assert any(row["id"] == str(issue.id) and "open checks" in row["reasons"] for row in gaps)


def test_explicit_project_request_is_reminded_without_adopting_work(env, monkeypatch):
    from plane.team.coordination import reminder_current

    project = env["project"]
    monkeypatch.setenv("TEAM_QA_PROJECTS", json.dumps({str(project.pk): {"coordinate": True}}))
    monkeypatch.setattr("plane.team.coordination._age", lambda *args: 121)
    issue = _issue(project, "Release review", group="started")
    room = Room.objects.create(workspace=project.workspace, project=project, kind="direct", purpose="work")
    Participant.objects.create(room=room, user=env["teammate"])
    msg = Message.objects.create(room=room, author=env["manager"].profile.user, text=SECRET, item=issue)
    req = Request.objects.create(message=msg, recipient=env["teammate"], issue=issue, kind="question")
    sweep()
    sweep()
    alert = Alert.objects.get(key=f"coord:request:{req.id}:first")
    assert reminder_current(alert) and SECRET not in alert.text
    assert not FlowStep.objects.exists()
    Request.objects.filter(pk=req.pk).update(resolved_at=timezone.now())
    assert not reminder_current(alert)
