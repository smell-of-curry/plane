# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Real sessions, database records and model signals, with a deterministic agent boundary."""

import json
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from types import SimpleNamespace
from unittest.mock import Mock
from uuid import uuid4

import pytest
from django.db import close_old_connections, connections
from django.utils import timezone

from plane.team import agents as runtime_agents
from plane.db.models import (
    DEFAULT_STATES,
    Issue,
    IssueAssignee,
    IssueLink,
    IssueRelation,
    Module,
    ModuleIssue,
    Project,
    ProjectMember,
    State,
    User,
    WorkspaceMember,
)
from plane.teamflow.engine import authorized, reconcile, report_work, request_resolved, request_rework
from plane.teamflow.models import Brief, Event, FlowStep, Handoff, WorkRun

pytestmark = [pytest.mark.contract, pytest.mark.django_db]


def member(workspace, project, *, name, role=15, bot=False):
    user = User.objects.create(username=uuid4().hex, email=f"{uuid4().hex}@example.test", display_name=name, is_bot=bot)
    WorkspaceMember.objects.create(workspace=workspace, member=user, role=role)
    ProjectMember.objects.create(project=project, member=user, role=role)
    return user


@pytest.fixture
def team(workspace, create_user, session_client, mock_celery, settings, monkeypatch, request):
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
    mapping = {"engineer": engineer, "reviewer": reviewer}
    responses = {}
    agents = SimpleNamespace(
        agent_for=lambda wid, pid, role: mapping.get(role),
        dispatch_work=Mock(return_value=True),
        cancel_work=Mock(return_value=True),
        inspect_work=Mock(return_value="queued"),
        ask=Mock(side_effect=lambda *args, **kwargs: str(uuid4())),
        request_answer=lambda request_id, agent_id: responses.get(request_id),
    )
    if getattr(request, "param", None) != "queue":
        for name, value in vars(agents).items():
            monkeypatch.setattr(runtime_agents, name, value)
    monkeypatch.setenv("TEAM_QA_FORGEJO_URL", "https://forge.example.test")
    policy = {"owner": "test", "repositories": {"beh": "server", "res": "resources"}}
    monkeypatch.setenv("TEAM_QA_PROJECTS", json.dumps({str(project.id): policy}))
    monkeypatch.setattr("plane.team.access.redis_instance", Mock())
    return SimpleNamespace(
        project=project,
        lead=create_user,
        artist=artist,
        engineer=engineer,
        reviewer=reviewer,
        responses=responses,
        agents=agents,
        client=session_client,
        workspace=workspace,
        root=f"/api/workspaces/{workspace.slug}/projects/{project.id}",
        flow=f"/api/workspaces/{workspace.slug}/team/flow/projects/{project.id}",
    )


def body(team, **more):
    return {
        "name": "Sample feature",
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
                {"key": "coding"},
                {"key": "review"},
            ],
            **more,
        },
    }


def create(team, payload=None):
    response = team.client.post(f"{team.root}/modules/", payload or body(team), format="json")
    assert response.status_code == 201, response.content
    assert response.data["total_issues"] == 4
    return SimpleNamespace(
        **{step.key.replace("-", "_"): step.issue for step in FlowStep.objects.filter(module_id=response.data["id"])}
    )


def move(issue, group):
    issue.refresh_from_db()
    issue.state = State.objects.get(project=issue.project, group=group)
    issue.save(update_fields=["state", "updated_at"])


def run(team, cards):
    move(cards.planning, "completed")
    reconcile(cards.coding.id)
    job = WorkRun.objects.get(step_id=cards.coding.id, phase="queued")
    assert report_work(job.id, team.engineer.id, "started", {})
    return job


def detail(team, issue):
    return f"{team.flow}/issues/{issue.id}/"


def test_template_retry_retains_one_copy_and_canonical_relations(team):
    data = body(team)
    first = create(team, data)
    second = create(team, data)
    assert first.coding.id == second.coding.id
    assert Module.objects.count() == 1
    assert Issue.objects.count() == ModuleIssue.objects.count() == 4
    assert IssueRelation.objects.count() == 5
    assert IssueRelation.objects.get(issue=first.coding, related_issue=first.assets).relation_type == "relates_to"
    assert IssueRelation.objects.get(issue=first.review, related_issue=first.assets).relation_type == "blocked_by"
    assert Brief.objects.get(issue=first.planning).acceptance
    data["name"] = "Different request"
    response = team.client.post(f"{team.root}/modules/", data, format="json")
    assert response.status_code == 409, response.content


def test_legacy_module_does_not_opt_in_from_short_titles_or_assignment(team):
    module = Module.objects.create(project=team.project, name="Legacy", status="in-progress")
    issue = Issue.objects.create(name="Coding", project=team.project)
    ModuleIssue.objects.create(project=team.project, issue=issue, module=module)
    IssueAssignee.objects.create(project=team.project, issue=issue, assignee=team.engineer)
    move(issue, "unstarted")
    reconcile(issue.id)
    team.agents.dispatch_work.assert_not_called()
    assert not FlowStep.objects.exists()


def test_template_rolls_back_if_owner_is_no_longer_active(team):
    ProjectMember.objects.filter(member=team.artist).update(is_active=False)
    response = team.client.post(f"{team.root}/modules/", body(team), format="json")
    assert response.status_code == 400, response.content
    assert not Module.objects.exists()
    assert not Issue.objects.exists()


def test_paused_short_circuit_then_one_claim_for_renamed_stage(team):
    cards = create(team)
    Module.objects.update(status="paused")
    move(cards.planning, "completed")
    reconcile(cards.coding.id)
    assert not WorkRun.objects.exists()
    Module.objects.update(status="in-progress")
    Issue.objects.filter(pk=cards.coding.id).update(name="Integration")
    reconcile(cards.coding.id)
    reconcile(cards.coding.id)
    team.agents.dispatch_work.assert_called_once()
    job = WorkRun.objects.get(step_id=cards.coding.id)
    assert Issue.objects.get(id=cards.coding.id).state.group == "unstarted"
    assert report_work(job.id, team.engineer.id, "started", {})
    assert report_work(job.id, team.engineer.id, "started", {})
    assert Issue.objects.get(id=cards.coding.id).state.group == "started"
    assert Event.objects.filter(run=job, action="started").count() == 1


def test_missing_context_asks_once_and_never_starts_from_only_a_title(team):
    cards = create(team, body(team, acceptance=""))
    move(cards.planning, "completed")
    reconcile(cards.coding.id)
    reconcile(cards.coding.id)
    team.agents.ask.assert_called_once()
    team.agents.dispatch_work.assert_not_called()
    response = team.client.patch(
        detail(team, cards.planning), {"version": 1, "acceptance": "Both players see the same flight."}, format="json"
    )
    assert response.status_code == 200, response.content
    reconcile(cards.coding.id)
    team.agents.dispatch_work.assert_called_once()


def test_asset_and_decision_are_independent_durable_blockers(team):
    cards = create(team)
    job = run(team, cards)
    payload = {
        "summary": "The flight code is ready for the final model.",
        "checkpoint": "feature/flight",
        "questions": [
            {"kind": "asset", "text": "Please attach the final model."},
            {"kind": "decision", "text": "Should it return?"},
        ],
        "blocked_by": [str(cards.assets.id)],
    }
    assert report_work(job.id, team.engineer.id, "waiting", payload)
    assert report_work(job.id, team.engineer.id, "waiting", payload)
    assert team.agents.ask.call_count == 2
    assert team.agents.ask.call_args_list[0].args[3] == str(team.artist.id)
    assert team.agents.ask.call_args_list[1].args[3] == str(team.lead.id)
    assert Issue.objects.get(pk=cards.coding.id).state.group == "unstarted"
    assert IssueAssignee.objects.filter(issue=cards.coding, assignee=team.engineer).exists()
    assert IssueRelation.objects.get(issue=cards.coding, related_issue=cards.assets).relation_type == "blocked_by"
    for pending in Handoff.objects.filter(step_id=cards.coding.id):
        team.responses[str(pending.request_id)] = "Private response"
        request_resolved(pending.request_id)
        reconcile(cards.coding.id)
    assert team.agents.dispatch_work.call_count == 1
    move(cards.assets, "completed")
    reconcile(cards.coding.id)
    reconcile(cards.coding.id)
    assert team.agents.dispatch_work.call_count == 2
    assert team.agents.dispatch_work.call_args.args[-1]["checkpoint"] == "feature/flight"
    assert len(team.agents.dispatch_work.call_args.args[-1]["answers"]) == 2
    assert "Private response" not in str(team.client.get(detail(team, cards.coding)).data)
    assert not report_work(job.id, team.engineer.id, "progress", {"summary": "Stale result"})


def test_progress_continues_while_waiting_for_optional_input(team):
    cards = create(team)
    job = run(team, cards)
    assert report_work(
        job.id,
        team.engineer.id,
        "progress",
        {
            "summary": "Implementing movement with a placeholder.",
            "questions": [{"kind": "asset", "text": "Is the texture ready?"}],
        },
    )
    reconcile(cards.coding.id)
    assert authorized(job.id, team.engineer.id)
    assert Issue.objects.get(pk=cards.coding.id).state.group == "started"
    assert team.agents.dispatch_work.call_count == 1


@pytest.mark.parametrize("change", ["assignee", "pause", "access", "deleted", "plan", "file", "assignment_removed"])
def test_stale_results_never_overwrite_current_owner_or_plan(team, change):
    cards = create(team)
    job = run(team, cards)
    if change == "assignee":
        IssueAssignee.objects.create(project=team.project, issue=cards.coding, assignee=team.artist)
    elif change == "assignment_removed":
        IssueAssignee.objects.filter(issue=cards.coding).delete()
    elif change == "pause":
        Module.objects.update(status="paused")
    elif change == "access":
        WorkspaceMember.objects.filter(member=team.engineer).update(is_active=False)
    elif change == "deleted":
        Issue.objects.filter(id=cards.coding.id).update(deleted_at=timezone.now())
    elif change == "plan":
        brief = Brief.objects.get(issue=cards.planning)
        brief.acceptance = "Changed on the active branch."
        brief.save()
    else:
        from plane.db.models import FileAsset

        FileAsset.objects.create(
            project=team.project,
            workspace=team.workspace,
            issue=cards.coding,
            entity_type="ISSUE_ATTACHMENT",
            is_uploaded=True,
        )
    assert not authorized(job.id, team.engineer.id)
    assert not report_work(
        job.id,
        team.engineer.id,
        "delivered",
        {
            "summary": "Old output",
            "pr_url": "https://forge.example.test/test/server/pulls/1",
        },
    )
    reconcile(cards.coding.id)
    team.agents.cancel_work.assert_called_once_with(str(job.id))
    assert not IssueLink.objects.exists()
    if change == "assignee":
        assert IssueAssignee.objects.filter(issue=cards.coding, assignee=team.artist).exists()


def test_operator_handover_stops_worker_and_preserves_history(team):
    cards = create(team)
    job = run(team, cards)
    url = detail(team, cards.coding)
    result = team.client.post(url, {"action": "pause"}, format="json")
    assert result.status_code == 200, result.content
    reconcile(cards.coding.id)
    assert not authorized(job.id, team.engineer.id)
    assert Issue.objects.get(pk=cards.coding.id).state.group == "unstarted"
    result = team.client.post(url, {"action": "takeover"}, format="json")
    assert result.status_code == 200, result.content
    reconcile(cards.coding.id)
    assert IssueAssignee.objects.get(issue=cards.coding).assignee_id == team.lead.id
    assert WorkRun.objects.get(id=job.id).phase == "stopped"
    assert FlowStep.objects.get(issue=cards.coding).status == "manual"
    assert team.agents.dispatch_work.call_count == 1


def test_brief_conflict_history_and_permission_boundaries(team):
    cards = create(team)
    url = detail(team, cards.planning)
    data = {"version": 1, "decisions": "Keep flight speed constant."}
    result = team.client.patch(url, data, format="json")
    assert result.status_code == 200, result.content
    assert result.data["brief"]["version"] == 2
    assert team.client.patch(url, data, format="json").status_code == 409
    assert team.client.get(f"{url}?version=1").data["brief"]["decisions"] == ""
    team.client.force_authenticate(user=team.artist)
    assert team.client.post(detail(team, cards.coding), {"action": "takeover"}, format="json").status_code == 403
    ProjectMember.objects.filter(member=team.artist).update(is_active=False)
    assert team.client.get(url).status_code == 403
    guest = member(team.workspace, team.project, name="Guest", role=5)
    team.client.force_authenticate(user=guest)
    assert team.client.get(f"{url}?version=2").status_code == 403


def test_review_needs_head_and_never_self_approves(team, monkeypatch):
    cards = create(team)
    job = run(team, cards)
    pr = "https://forge.example.test/test/server/pulls/1"
    for other in ["https://example.test/test/server/pulls/1", pr + "?auth=bad", pr.replace("server", "unrelated")]:
        assert not report_work(job.id, team.engineer.id, "delivered", {"summary": "Submitted", "pr_url": other})
    assert not IssueLink.objects.exists()
    assert report_work(job.id, team.engineer.id, "delivered", {"summary": "Submitted", "pr_url": pr})
    assert IssueLink.objects.get(issue=cards.coding).url == pr
    move(cards.assets, "completed")
    reconcile(cards.review.id)
    assert not WorkRun.objects.filter(step_id=cards.review.id).exists()
    current = {"head": "a" * 40, "url": pr}
    monkeypatch.setattr("plane.teamqa.service.review_context", lambda issue_id: [current])
    reconcile(cards.review.id)
    reviewer_job = WorkRun.objects.get(step_id=cards.review.id)
    assert not report_work(reviewer_job.id, team.engineer.id, "started", {})
    assert report_work(reviewer_job.id, team.reviewer.id, "started", {})
    assert report_work(reviewer_job.id, team.reviewer.id, "delivered", {"summary": "Review complete."})
    reconcile(cards.review.id)
    assert WorkRun.objects.filter(step_id=cards.review.id).count() == 1
    assert Issue.objects.get(pk=cards.review.id).state.group == "started"
    current["head"] = "b" * 40
    reconcile(cards.review.id)
    assert WorkRun.objects.filter(step_id=cards.review.id).count() == 2
    move(cards.coding, "unstarted")
    request_rework(cards.coding.id, "Visual defect", team.artist.id)
    reconcile(cards.coding.id)
    assert WorkRun.objects.filter(step_id=cards.coding.id).count() == 2


def test_missing_worker_record_retries_the_same_external_key(team):
    cards = create(team)
    move(cards.planning, "completed")
    reconcile(cards.coding.id)
    team.agents.inspect_work.return_value = "missing"
    WorkRun.objects.filter(step_id=cards.coding.id).update(next_check=None)
    reconcile(cards.coding.id)
    calls = team.agents.dispatch_work.call_args_list
    assert len(calls) == 2 and calls[0].args[3] == calls[1].args[3]
    assert WorkRun.objects.filter(step_id=cards.coding.id).count() == 1


def test_native_relationship_edits_reject_cycles_and_last_handoff_removal(team):
    cards = create(team)
    url = f"{team.root}/issues/{cards.planning.id}/issue-relation/"
    response = team.client.post(url, {"relation_type": "blocked_by", "issues": [str(cards.review.id)]}, format="json")
    assert response.status_code == 400, response.content
    assert IssueRelation.objects.count() == 5
    url = f"{team.root}/issues/{cards.review.id}/remove-relation/"
    assert team.client.post(url, {"related_issue": str(cards.assets.id)}, format="json").status_code == 204
    assert team.client.post(url, {"related_issue": str(cards.coding.id)}, format="json").status_code == 400


@pytest.mark.django_db(transaction=True)
def test_concurrent_claims_and_duplicate_signals_have_one_run(team):
    cards = create(team)
    move(cards.planning, "completed")
    barrier = Barrier(2, timeout=10)

    def claim():
        close_old_connections()
        try:
            barrier.wait()
            reconcile(cards.coding.id)
        finally:
            connections.close_all()

    with ThreadPoolExecutor(max_workers=2) as pool:
        jobs = [pool.submit(claim) for _ in range(2)]
        for job in jobs:
            job.result(timeout=20)
    team.agents.dispatch_work.assert_called_once()
    assert WorkRun.objects.filter(step_id=cards.coding.id).count() == 1


def test_reviewer_reopens_own_linked_coding_once_per_head_and_stops_after_two_rounds(team, monkeypatch):
    cards = create(team)
    job = run(team, cards)
    move(cards.assets, "completed")
    pr = "https://forge.example.test/test/server/pulls/10"
    current = {"head": "a" * 40, "url": pr}
    monkeypatch.setattr("plane.teamqa.service.review_context", lambda issue_id: [current])
    for attempt, head in enumerate("abc"):
        current["head"] = head * 40
        assert report_work(
            job.id,
            team.engineer.id,
            "delivered",
            {
                "summary": "Fixed flight.",
                "checkpoint": "feature/flight",
                "pr_url": pr,
            },
        )
        reconcile(cards.review.id)
        reviewer = WorkRun.objects.get(step_id=cards.review.id, phase="queued")
        assert report_work(reviewer.id, team.reviewer.id, "started", {})
        findings = {"changes_requested": True, "target": "coding", "summary": "Check landing after rain."}
        assert not report_work(reviewer.id, team.reviewer.id, "delivered", {**findings, "target": "res-integration"})
        assert report_work(reviewer.id, team.reviewer.id, "delivered", findings)
        assert report_work(reviewer.id, team.reviewer.id, "delivered", findings)
        assert Issue.objects.get(pk=cards.review.id).state.group == "unstarted"
        reconcile(cards.coding.id)
        reconcile(cards.review.id)
        assert WorkRun.objects.filter(step_id=cards.review.id).count() == attempt + 1
        if attempt < 2:
            job = WorkRun.objects.get(step_id=cards.coding.id, phase="queued")
            context = team.agents.dispatch_work.call_args.args[-1]
            assert context["last_update"] == findings["summary"]
            assert context["checkpoint"] == "feature/flight"
            assert report_work(job.id, team.engineer.id, "started", {})
    assert FlowStep.objects.get(issue=cards.review).status == "failed"
    assert Issue.objects.get(pk=cards.coding.id).state.group == "completed"
    assert Event.objects.filter(step_id=cards.coding.id, action="change_request").count() == 2
    assert WorkRun.objects.filter(step_id=cards.coding.id).count() == 3


def test_brief_change_requires_plan_confirmation_before_automatic_restart(team):
    cards = create(team)
    first = run(team, cards)
    assert (
        team.client.patch(
            detail(team, cards.planning), {"version": 1, "acceptance": "A second player can also steer."}, format="json"
        ).status_code
        == 200
    )
    reconcile(cards.coding.id)
    assert not authorized(first.id, team.engineer.id)
    reconcile(cards.coding.id)
    assert team.agents.dispatch_work.call_count == 1
    move(cards.planning, "unstarted")
    move(cards.planning, "completed")
    reconcile(cards.coding.id)
    assert team.agents.dispatch_work.call_count == 2
    assert team.agents.dispatch_work.call_args.args[-1]["brief"]["version"] == 2


def test_stage_titles_are_only_contextual_for_authorized_viewers(team):
    from plane.app.views.search.base import GlobalSearchEndpoint
    from plane.teamflow.titles import title_for

    cards = create(team)
    assert title_for(cards.coding, team.lead.id) == "Sample feature · Coding"
    assert title_for(cards.coding, uuid4()) == "Coding"
    assert Issue.objects.get(pk=cards.coding.id).name == "Coding"
    search = GlobalSearchEndpoint()
    search.request = SimpleNamespace(user=team.lead)
    hits = search.filter_issues("Coding", team.workspace.slug, team.project.id, "false")
    assert hits[0]["name"] == "Coding"
    assert hits[0]["module_name"] == "Sample feature"
    Module.objects.update(archived_at=timezone.now())
    assert title_for(Issue.objects.get(id=cards.coding.id), team.lead.id) == "Coding"
    assert search.filter_issues("Coding", team.workspace.slug, team.project.id, "false")[0]["module_name"] is None


def legacy(team, *, status="in-progress"):
    module = Module.objects.create(project=team.project, name="Existing work", lead=team.lead, status=status)
    cards = {}
    for key in ["planning", "assets", "coding", "review"]:
        card = Issue.objects.create(
            name=key.title(), project=team.project, description_html="<p>Preserve this work</p>"
        )
        ModuleIssue.objects.create(project=team.project, issue=card, module=module)
        move(card, "completed" if key == "planning" else "unstarted")
        cards[key] = card
    IssueAssignee.objects.create(project=team.project, issue=cards["assets"], assignee=team.artist)
    return f"{team.flow}/modules/{module.id}/adoption/", SimpleNamespace(**cards)


def approval(team, path, agents):
    result = team.client.get(path)
    assert result.status_code == 200, result.content
    assert result.data["available"] and not result.data["reasons"]
    return {
        "review": result.data["review"],
        "request_id": str(uuid4()),
        "agents": agents,
        "repositories": ["server"],
        "confirm": True,
    }


def test_legacy_module_links_only_changes_relationships_then_scoped_opt_in(team):
    path, cards = legacy(team)
    plan = detail(team, cards.planning)
    preview = team.client.get(path)
    assert len(preview.data["links"]) == 5
    assert not preview.data["ready"]
    assert not IssueRelation.objects.exists()
    assert team.client.post(path, approval(team, path, ["coding"]), format="json").status_code == 400
    assert not FlowStep.objects.exists()
    result = team.client.post(path, approval(team, path, []), format="json")
    assert result.status_code == 200, result.content
    assert IssueRelation.objects.count() == 5
    assert not FlowStep.objects.exists()
    assert IssueAssignee.objects.count() == 1
    assert (
        team.client.patch(
            plan,
            {
                "version": 0,
                "outcome": "Steer the plane.",
                "acceptance": "Both players see the plane.",
            },
            format="json",
        ).status_code
        == 200
    )
    data = approval(team, path, ["coding"])
    assert team.client.post(path, data, format="json").status_code == 200
    assert team.client.post(path, data, format="json").status_code == 200
    assert IssueAssignee.objects.get(issue=cards.coding).assignee == team.engineer
    assert IssueAssignee.objects.get(issue=cards.assets).assignee == team.artist
    assert not IssueAssignee.objects.filter(issue=cards.review).exists()
    assert not FlowStep.objects.get(issue=cards.review).role
    assert Issue.objects.get(pk=cards.coding.id).description_stripped == "Preserve this work"
    reconcile(cards.coding.id)
    team.agents.dispatch_work.assert_called_once()


def test_adoption_refuses_stale_preview_and_unauthorized_actor(team):
    path, cards = legacy(team)
    original = approval(team, path, ["coding"])
    team.client.force_authenticate(user=team.artist)
    assert team.client.get(path).status_code == 403
    assert team.client.post(path, original, format="json").status_code == 403
    team.client.force_authenticate(user=team.lead)
    IssueAssignee.objects.create(project=team.project, issue=cards.coding, assignee=team.artist)
    assert team.client.post(path, original, format="json").status_code == 409
    data = approval(team, path, ["coding"])
    assert team.client.post(path, data, format="json").status_code == 409
    assert not IssueRelation.objects.exists()
    assert IssueAssignee.objects.get(issue=cards.coding).assignee == team.artist
    assert not WorkRun.objects.exists()


def test_adoption_excludes_duplicates_and_template_source(team):
    path, cards = legacy(team)
    module = Module.objects.get()
    module.name = "Template Module"
    module.save()
    assert team.client.get(path).data["reasons"]
    other = Issue.objects.create(project=team.project, name=cards.coding.name)
    ModuleIssue.objects.create(project=team.project, module=module, issue=other)
    assert not team.client.get(path).data["available"]
    assert not FlowStep.objects.exists()


def test_admin_inspection_counts_paused_and_inactive_without_writing(team):
    from io import StringIO
    from django.core.management import call_command

    _, cards = legacy(team, status="paused")
    ProjectMember.objects.filter(member=team.artist).update(is_active=False)
    out = StringIO()
    call_command("inspect_teamflow", workspace=team.workspace.slug, project="TEAM", stdout=out)
    inventory = json.loads(out.getvalue())
    assert inventory["dry_run"]
    counts = inventory["counts"]
    assert counts["open_coding_in_paused_modules"] == 1
    assert counts["open_coding_unassigned"] == 1
    assert counts["open_inactive_owners_only"] == 1
    assert counts["open_standard_stages_with_relationships"] == 0
    assert counts["items"] == 4
    assert counts["open"] == 3
    module = inventory["projects"][0]["modules"][0]
    assert module["status"] == "paused"
    assert len(module["proposed_links_for_review"]) == 5
    assert "Preserve this work" not in out.getvalue()
    assert not IssueRelation.objects.exists()
    assert not FlowStep.objects.exists()
    assert not WorkRun.objects.exists()
    assert not team.agents.ask.called
    assert IssueAssignee.objects.get(issue=cards.assets).assignee_id == team.artist.id


@pytest.mark.parametrize("team", ["queue"], indirect=True)
@pytest.mark.parametrize("coordinated", [False, True])
def test_queue_to_asset_request_and_resumption_with_project_membership(team, monkeypatch, settings, coordinated):
    """The real scheduler, recipient lookup, room, upload API and resume worker share one request."""
    from django.core.files.uploadedfile import SimpleUploadedFile
    from plane.team.models import Agent, Alert, Job, Profile, Request
    from plane.team.tasks import execute, resume

    storage = Mock()
    monkeypatch.setattr("plane.team.messages.S3Storage", lambda: storage)
    monkeypatch.setattr(runtime_agents, "enabled", lambda: True)
    decisions = Mock(
        return_value={
            "action": "waiting",
            "summary": "Waiting for a model.",
            "questions": [{"kind": "asset", "step": "assets", "text": "Please attach the final model."}],
            "checkpoint": "feature/flight",
        }
    )
    monkeypatch.setattr("plane.team.inference.decide", decisions)
    settings.AWS_STORAGE_BUCKET_NAME = "test"
    profile, _ = Profile.objects.get_or_create(user=team.engineer, workspace=team.workspace)
    worker = Agent.objects.create(
        profile=profile,
        owner=team.lead,
        role="engineer",
        bot="test",
        space="isolated",
        permissions=["work", "coordinate"],
        paused=False,
    )
    worker.projects.add(team.project)
    if coordinated:
        coordinator = member(team.workspace, team.project, name="Coordinator", bot=True)
        router = Agent.objects.create(
            profile=Profile.objects.create(user=coordinator, workspace=team.workspace),
            owner=team.lead,
            role="asset",
            bot="router",
            space="isolated",
            permissions=["coordinate"],
            paused=False,
        )
        router.projects.add(team.project)
        decisions.return_value["questions"][0]["recipient_id"] = str(coordinator.pk)
    cards = create(team)
    move(cards.planning, "completed")
    reconcile(cards.coding.id)
    job = Job.objects.get(kind="work")
    execute(str(job.id))
    request = Request.objects.get(issue=cards.coding)
    assert request.message.author_id == (coordinator.id if coordinated else team.engineer.id)
    assert request.recipient_id == team.artist.id
    assert Alert.objects.filter(message=request.message, recipient=team.artist).count() == 1
    assert Issue.objects.get(pk=cards.coding.pk).state.group == "unstarted"
    assert not authorized(job.key[4:], team.engineer.id)
    resume(str(request.id))
    reconcile(cards.coding.id)
    assert Job.objects.filter(kind="work").count() == 1
    room = f"/api/workspaces/{team.workspace.slug}/team/rooms/{request.message.room_id}/messages/"
    assert team.client.get(room).status_code in (403, 404)
    team.client.force_authenticate(user=team.artist)
    assert team.client.get(room).status_code == 200
    file = SimpleUploadedFile("flight.txt", b"Approved asset", content_type="text/plain")
    reply = team.client.post(
        room,
        {
            "client_id": str(uuid4()),
            "parent_id": str(request.message_id),
            "files": file,
            "text": "Private delivery note.",
        },
        format="multipart",
    )
    assert reply.status_code == 201, reply.content
    storage.s3_client.put_object.assert_called_once()
    if coordinated:
        assert runtime_agents.request_answer(request.id, team.reviewer.id) is None
        router.paused = True
        router.save()
        resume(str(request.id))
        assert Handoff.objects.filter(resolved_at__isnull=True).exists()
        router.paused = False
        router.save()
    resume(str(request.id))
    resume(str(request.id))
    assert not Handoff.objects.filter(resolved_at__isnull=True).exists()
    reconcile(cards.coding.id)
    next_job = Job.objects.exclude(id=job.id).get(kind="work")
    assert next_job.context["checkpoint"] == "feature/flight"
    assert "flight.txt" in next_job.context["answers"][0]["answer"]
    if coordinated:
        assert "Private delivery note." not in str(next_job.context)
        assert "version" in next_job.context["answers"][0]["answer"]
    assert "flight.txt" not in str(team.client.get(detail(team, cards.coding)).data)
    decisions.return_value = {"action": "progress", "summary": "Integrating the approved file."}
    execute(str(next_job.id))
    assert Issue.objects.get(pk=cards.coding.pk).state.group == "started"
    assert decisions.call_count == 2
    worker.paused = True
    worker.save()
    execute(str(next_job.id))
    reconcile(cards.coding.id)
    assert decisions.call_count == 2
    assert not authorized(next_job.key[4:], team.engineer.id)
    assert Issue.objects.get(pk=cards.coding.pk).state.group == "unstarted"


def test_source_template_reuses_current_feature_description_and_reviewed_criteria(team, monkeypatch):
    _, legacy_cards = legacy(team)
    source = Module.objects.get()
    monkeypatch.setenv("TEAM_FLOW_SOURCE_MODULES", json.dumps({str(team.project.id): str(source.id)}))
    result = team.client.patch(
        detail(team, legacy_cards.planning),
        {
            "version": 0,
            "acceptance": "Check the second view.",
            "decisions": "Old project-specific decision.",
        },
        format="json",
    )
    assert result.status_code == 200
    response = team.client.get(f"{team.flow}/templates/")
    assert response.status_code == 200
    presets = {item["key"]: item for item in response.data["templates"]}
    assert presets["feature"]["brief"]["acceptance"] == "Check the second view."
    assert "decisions" not in presets["feature"]["brief"]
    assert not presets["bug"]["brief"]
    source_stage = next(item for item in response.data["stages"] if item["key"] == "coding")
    assert source_stage["source"] == f"TEAM-{legacy_cards.coding.sequence_id}"
    assert source_stage["description"] == "Preserve this work"
    draft = body(team)
    draft["flow"].pop("acceptance")
    cards = create(team, draft)
    assert Brief.objects.get(issue=cards.planning).acceptance == "Check the second view."
    assert not Brief.objects.get(issue=cards.planning).decisions
    assert not FlowStep.objects.filter(module=source).exists()


def test_independent_custom_stages_share_a_brief_without_implicit_dependencies(team):
    payload = body(
        team,
        template="custom",
        steps=[
            {"key": "assets", "independent": True},
            {"key": "coding", "independent": True},
        ],
    )
    result = team.client.post(f"{team.root}/modules/", payload, format="json")
    assert result.status_code == 201, result.content
    coding = FlowStep.objects.get(key="coding")
    assets = FlowStep.objects.get(key="assets")
    assert not IssueRelation.objects.exists()
    assert team.client.get(detail(team, coding.issue)).data["plan"]["id"] == str(assets.issue_id)
    reconcile(coding.issue_id)
    team.agents.dispatch_work.assert_called_once()
    assert assets.issue.state.group == "unstarted"


def test_agent_cannot_be_a_prerequisite_for_its_own_authorizing_plan(team):
    payload = body(
        team,
        template="custom",
        steps=[
            {"key": "coding", "independent": True},
            {"key": "planning", "blocked_by": ["coding"]},
        ],
    )
    result = team.client.post(f"{team.root}/modules/", payload, format="json")
    assert result.status_code == 400, result.content
    assert not FlowStep.objects.exists()
    assert not Module.objects.exists()
