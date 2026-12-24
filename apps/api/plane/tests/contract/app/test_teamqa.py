# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

import json
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from datetime import datetime, timedelta, timezone as tz
from io import BytesIO
from threading import Barrier
from types import SimpleNamespace
from unittest.mock import patch
from uuid import uuid4

import pytest
from django.db import connection, connections
from django.test.utils import CaptureQueriesContext
from django.utils import timezone
from rest_framework.test import APIClient

from plane.db.models import (
    FileAsset,
    Issue,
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
from plane.team import delivery
from plane.team.models import Alert, Message, Participant, Profile, Room
from plane.teamflow.models import Brief, FlowStep, StepStatus
from plane.teamqa.connectors import digest
from plane.teamqa.models import Build, Check, Notice, Record, Review
from plane.teamqa.notices import coordinate
from plane.teamqa.prepare import prepare
from plane.teamqa.service import enroll, refresh
from plane.teamqa.tasks import reconcile_state, synchronize_reviews


pytestmark = [pytest.mark.contract, pytest.mark.django_db]
SPEC = {
    "action": "Join from the hub.",
    "expected": "Start with the correct inventory.",
    "setup": "Use two disposable accounts.",
    "players": 2,
    "platform": "PC",
    "target": "coding",
}
DETAILS = {"device": "Windows", "client_version": "example-1", "context": "fresh pack"}
CANDIDATE = {
    "prs": [
        {
            "repo": "engine",
            "role": "beh",
            "number": 87,
            "head": "a" * 40,
            "branch": "example",
            "ci": "pending",
            "state": "open",
            "url": "https://git.example/team/engine/pulls/87",
            "author": "example",
            "review": "awaiting review",
            "files": [],
        }
    ],
    "server": "PR-87",
    "join": "Hub → PR-87",
    "deployed": "2026-12-10T16:00:00Z",
    "beh": "a" * 40,
    "res": "b" * 40,
    "run": {"status": "passed"},
}


@pytest.fixture
def qa(workspace, create_user, session_client, monkeypatch, mock_celery):
    project = Project.objects.create(workspace=workspace, name="Project", identifier="PRJ")
    ProjectMember.objects.create(project=project, member=create_user, role=20)
    monkeypatch.setenv(
        "TEAM_QA_PROJECTS",
        json.dumps(
            {
                str(project.pk): {"owner": "team", "repositories": {"beh": "engine", "res": "assets"}},
            }
        ),
    )
    monkeypatch.setenv("TEAM_QA_FORGEJO_URL", "https://git.example")
    states = {
        group: State.objects.create(project=project, name=name, group=group, color="#012345")
        for group, name in [("unstarted", "Todo"), ("started", "Active"), ("completed", "Done")]
    }
    module = Module.objects.create(project=project, name="Demo", status="in-progress")
    issue = Issue.objects.create(project=project, name="Review", state=states["unstarted"])
    code = Issue.objects.create(project=project, name="Coding", state=states["completed"])
    for row in (issue, code):
        ModuleIssue.objects.create(project=project, issue=row, module=module)
    FlowStep.objects.create(issue=code, module=module, key="coding")
    IssueLink.objects.create(issue=code, project=project, url="https://git.example/team/engine/pulls/87")
    base = f"/api/workspaces/{workspace.slug}/team/qa/"
    path = f"{base}{issue.pk}/"
    with patch("plane.teamqa.service.observe", side_effect=lambda *args: (deepcopy(CANDIDATE), "")) as probe:
        yield SimpleNamespace(
            workspace=workspace,
            project=project,
            module=module,
            issue=issue,
            code=code,
            base=base,
            path=path,
            client=session_client,
            actor=create_user,
            probe=probe,
        )


def add_check(qa, overrides=None):
    enroll(qa.issue, explicit=True)
    build = refresh(qa.issue.pk)
    response = qa.client.post(
        qa.path, {"action": "add", "build_id": str(build.pk), "spec": {**SPEC, **(overrides or {})}}, format="json"
    )
    assert response.status_code == 200, response.data
    return {"build_id": str(build.pk), "check_id": str(response.data["build"]["checks"][-1]["id"])}


def post(qa, action, payload, expected=200, client=None):
    response = (client or qa.client).post(qa.path, {**payload, "action": action}, format="json")
    assert response.status_code == expected, response.data
    return response.data


def member(qa, role=15):
    user = User.objects.create(username="tester", email="tester@example.invalid")
    WorkspaceMember.objects.create(workspace=qa.workspace, member=user, role=role)
    ProjectMember.objects.create(project=qa.project, member=user, role=role)
    client = APIClient()
    client.force_authenticate(user=user)
    return user, client


def test_new_draft_wakes_only_committed_active_adopted_review(qa, monkeypatch, django_capture_on_commit_callbacks):
    from unittest.mock import Mock

    from plane.teamqa.tasks import wake_review

    sync = Mock()
    monkeypatch.setattr("plane.teamqa.tasks.synchronize_review.delay", sync)
    with django_capture_on_commit_callbacks(execute=True):
        wake_review(qa.module.id)
    sync.assert_not_called()
    FlowStep.objects.create(module=qa.module, issue=qa.issue, key="review")
    with django_capture_on_commit_callbacks(execute=True):
        wake_review(qa.module.id)
        sync.assert_not_called()
    sync.assert_called_once_with(str(qa.issue.id))
    qa.module.status = "paused"
    qa.module.save()
    with django_capture_on_commit_callbacks(execute=True):
        wake_review(qa.module.id)
    sync.assert_called_once()


def test_no_retroactive_enrolment_and_paused_module(qa):
    synchronize_reviews()
    assert not Review.objects.exists()
    FlowStep.objects.create(module=qa.module, issue=qa.issue, key="review")
    synchronize_reviews()
    assert Review.objects.get().pk == qa.issue.id
    fields = add_check(qa)
    qa.module.status = "paused"
    qa.module.save()
    qa.probe.reset_mock()
    post(qa, "claim", fields, 409)
    qa.probe.assert_not_called()
    assert qa.client.get(qa.path).data["build"]["available"] is False


def test_unresolved_questions_hold_new_claims_until_the_answer_is_recorded(qa):
    fields = add_check(qa)
    tester, client = member(qa)
    room = Room.objects.create(workspace=qa.workspace, project=qa.project, purpose="qa", kind="group")
    Participant.objects.create(room=room, user=tester)
    Build.objects.filter(pk=fields["build_id"]).update(questions="Which route should we test?")
    post(qa, "claim", fields, 409, client)
    assert not Record.objects.filter(action="claim").exists()
    assert client.get(qa.base).data == []
    pending = client.get(qa.path).data
    assert pending["build"]["available"] is True
    assert not pending["can_test"]
    assert not pending["can_manage"]
    lead = qa.client.get(qa.base).data
    assert len(lead) == 1 and lead[0]["needs_answer"] is True
    assert lead[0]["open_checks"] == 0 and "questions" not in lead[0]
    assert "Which route should we test?" not in json.dumps(lead, default=str)
    admin = qa.client.get(qa.path).data
    assert admin["can_manage"] and admin["can_test"]
    post(qa, "claim", fields, 409)
    answer = "Use the north route."
    post(qa, "clarify", {**fields, "answer": answer})
    assert client.get(qa.base).data[0]["open_checks"] == 1
    ready = client.get(qa.path).data
    assert ready["can_test"] and not ready["build"]["questions"]
    assert next(r for r in ready["build"]["records"] if r["action"] == "clarify")["details"]["answer"] == answer
    post(qa, "claim", fields, client=client)


def test_question_does_not_hide_or_duplicate_a_check_already_claimed(qa):
    fields = add_check(qa)
    tester, client = member(qa)
    room = Room.objects.create(workspace=qa.workspace, project=qa.project, purpose="qa", kind="group")
    Participant.objects.create(room=room, user=tester)
    post(qa, "claim", fields, client=client)
    post(qa, "add", {"build_id": fields["build_id"], "spec": {**SPEC, "platform": "Mobile"}})
    Build.objects.filter(pk=fields["build_id"]).update(questions="Which route should we test?")
    post(qa, "claim", fields, client=client)
    assert Record.objects.filter(action="claim").count() == 1
    row = client.get(qa.base).data[0]
    assert row["mine"] == 1 and row["open_checks"] == 0
    assert row["needs_answer"] is False and "questions" not in row
    assert client.get(qa.path).data["can_test"]
    post(qa, "release", fields, client=client)
    assert client.get(qa.base).data == []
    post(qa, "claim", fields, 409, client)


def test_single_claim_and_membership_revocation(qa):
    fields = add_check(qa)
    tester, client = member(qa, 20)
    post(qa, "claim", fields, client=client)
    post(qa, "claim", fields, client=client)
    post(qa, "claim", fields, 409)
    assert Record.objects.filter(action="claim").count() == 1
    post(qa, "passed", {**fields, **DETAILS}, 409)
    ProjectMember.objects.filter(project=qa.project, member=tester).update(is_active=False)
    assert client.get(qa.path).status_code in (403, 404)
    assert client.get(qa.base).data == []
    assert client.post(qa.path, {**fields, **DETAILS, "action": "passed"}, format="json").status_code in (403, 404)
    post(qa, "release", fields)
    post(qa, "claim", fields)
    assert Check.objects.get().tester == qa.actor


def test_wrong_device_reopens_for_a_matching_tester_and_prevents_approval(qa):
    fields = add_check(qa)
    tester, client = member(qa)
    room = Room.objects.create(workspace=qa.workspace, project=qa.project, purpose="qa", kind="group")
    Participant.objects.create(room=room, user=tester)
    wrong = {**fields, **DETAILS, "device": "Mobile", "device_model": "iPad"}
    post(qa, "passed", wrong, 409)
    post(qa, "claim", fields)
    result = post(qa, "passed", wrong)
    assert result["summary"] == {"partial": 1}
    row = result["build"]["checks"][0]
    assert row["status"] == "partial" and row["tester_id"] is None
    assert row["records"][0]["action"] == "partial"
    assert row["records"][0]["details"]["device_model"] == "iPad"
    assert Record.objects.get(action="partial").actor_id == qa.actor.pk
    post(qa, "approve", fields, 409)
    post(qa, "passed", wrong, 409)
    todo = client.get(qa.base).data[0]
    assert todo["open_checks"] == todo["pending"] == 1 and not todo["mine"]
    post(qa, "claim", fields, client=client)
    assert post(qa, "release", fields, client=client)["summary"] == {"partial": 1}
    post(qa, "claim", fields, client=client)
    passed = post(qa, "passed", {**fields, **DETAILS}, client=client)
    assert passed["summary"] == {"passed": 1}
    assert passed["build"]["checks"][0]["tester_id"] == tester.pk
    assert Record.objects.filter(action="partial").count() == 1
    post(qa, "approve", fields)


def test_legacy_pass_is_reconciled_once_preserving_authorship_and_time(qa):
    fields = add_check(qa)
    check = Check.objects.get()
    Check.objects.update(status=Check.Status.PASSED, tester=qa.actor)
    original = Record.objects.create(
        build=check.build, test_case=check, actor=qa.actor, action="passed", details={**DETAILS, "device": "PS5"}
    )
    assert qa.client.get(qa.path).data["summary"] == {"partial": 1}
    post(qa, "approve", fields, 409)
    refresh(qa.issue.pk)
    refresh(qa.issue.pk)
    check.refresh_from_db()
    assert check.tester_id is None and check.status == Check.Status.UNTESTED
    row = qa.client.get(qa.path).data["build"]["checks"][0]
    assert row["status"] == "partial"
    entry = row["records"][0]
    assert entry["action"] == "partial" and entry["id"] == original.pk and entry["at"] == original.at
    assert entry["actor"] and entry["details"]["device"] == "PS5"
    assert list(check.records.values_list("action", flat=True)) == ["passed", "add"]
    post(qa, "claim", fields)
    assert post(qa, "passed", {**fields, **DETAILS})["summary"] == {"passed": 1}
    refresh(qa.issue.pk)
    assert Check.objects.get().status == Check.Status.PASSED


def test_legacy_signed_off_build_is_not_reopened(qa):
    fields = add_check(qa)
    post(qa, "claim", fields)
    post(qa, "passed", {**fields, **DETAILS})
    post(qa, "approve", fields)
    Record.objects.filter(action="passed").update(details={**DETAILS, "device": "Android"})
    refresh(qa.issue.pk)
    assert qa.client.get(qa.path).data["summary"] == {"passed": 1}
    assert Check.objects.get().status == Check.Status.PASSED


@pytest.mark.parametrize("outcome", ["passed", "failed"])
def test_context_keeps_another_testers_claim_result_and_bug(qa, outcome):
    fields = add_check(qa)
    tester, client = member(qa)
    post(qa, "context", {**fields, "actual": "Non-tester"}, 403, client)
    room = Room.objects.create(workspace=qa.workspace, project=qa.project, purpose="qa", kind="group")
    Participant.objects.create(room=room, user=tester)
    post(qa, "context", {**fields, "actual": "First observation"}, client=client)
    assert Check.objects.get().status == Check.Status.UNTESTED
    post(qa, "claim", fields)
    post(qa, "context", {**fields, "device": "Mobile"}, 400, client)
    post(qa, "context", {**fields, "context": "Second observation"}, client=client)
    assert Check.objects.get().tester_id == qa.actor.pk
    post(qa, "passed", {**fields, **DETAILS}, 409, client)
    # A real failure is actionable even when found on another device.
    device = "PS5" if outcome == "failed" else "Windows"
    post(qa, outcome, {**fields, **DETAILS, "actual": "Result", "device": device})
    before = Check.objects.get()
    evidence = FileAsset.objects.create(
        project=qa.project,
        workspace=qa.workspace,
        issue=qa.code,
        asset="example.png",
        attributes={"type": "image/png", "name": "example.png"},
        is_uploaded=True,
        entity_type=FileAsset.EntityTypeContext.ISSUE_ATTACHMENT,
    )
    upload = {**fields, "evidence_id": str(evidence.pk)}
    post(qa, "context", upload, 400, client)
    FileAsset.objects.filter(pk=evidence.pk).update(issue=qa.issue)
    post(qa, "context", upload, client=client)
    post(qa, "context", {**fields, "actual": "New detail"}, client=client)
    row = qa.client.get(qa.path).data["build"]["checks"][0]
    assert row["tester_id"] == qa.actor.pk and row["status"] == outcome
    assert row["records"][0]["details"]["actual"] == "New detail"
    assert row["records"][1]["file"]["id"] == evidence.pk
    assert row["records"][2]["action"] == outcome
    assert Record.objects.filter(action="context", actor=tester).count() == 4
    assert Check.objects.get().bug_id == before.bug_id
    assert bool(before.bug_id) == (outcome == "failed")
    post(qa, "context", {**fields, "check_id": str(uuid4()), "actual": "Wrong check"}, 409, client)
    post(qa, "pause", {})
    post(qa, "context", {**fields, "actual": "Paused"}, 409, client)


def test_restricted_guest_and_issue_move(qa):
    add_check(qa)
    _, guest = member(qa, 5)
    assert guest.get(qa.path).status_code == 403
    new_project = Project.objects.create(workspace=qa.workspace, name="Other", identifier="OTH")
    Issue.objects.filter(pk=qa.issue.pk).update(project=new_project)
    assert qa.client.get(qa.path).status_code == 404
    assert qa.client.get(qa.base).data == []


def test_failure_reopens_only_affected_work_and_preserves_history(qa):
    fields = add_check(qa)
    post(qa, "add", {"build_id": fields["build_id"], "spec": {**SPEC, "platform": "Xbox"}})
    other = Check.objects.get(spec__platform="Xbox")
    xbox = {**fields, "check_id": str(other.pk)}
    post(qa, "claim", xbox)
    post(qa, "passed", {**xbox, **DETAILS, "device": "Xbox Series S"})
    post(qa, "claim", fields)
    post(qa, "failed", {**fields, **DETAILS}, 400)
    post(qa, "failed", {**fields, **DETAILS, "actual": "The inventory is empty.", "evidence_id": str(uuid4())}, 400)
    assert not IssueRelation.objects.filter(issue=qa.issue).exists()
    evidence = FileAsset.objects.create(
        project=qa.project,
        workspace=qa.workspace,
        issue=qa.issue,
        asset="example.png",
        attributes={"type": "image/png", "name": "example.png"},
        is_uploaded=True,
        entity_type=FileAsset.EntityTypeContext.ISSUE_ATTACHMENT,
    )
    failure = {**fields, **DETAILS, "actual": "The inventory is empty.", "evidence_id": str(evidence.pk)}
    post(qa, "failed", failure)
    post(qa, "failed", failure, 409)
    assert IssueRelation.objects.filter(issue=qa.issue, relation_type="blocked_by").count() == 1
    assert Record.objects.get(action="failed").asset == evidence
    qa.code.refresh_from_db()
    qa.issue.refresh_from_db()
    assert qa.code.state.group == "unstarted"
    assert qa.issue.state.group == "unstarted"
    assert Check.objects.get(id=other.pk).status == "passed"
    qa.probe.side_effect = lambda *args: ({**deepcopy(CANDIDATE), "res": "c" * 40}, "")
    current = refresh(qa.issue.pk)
    assert current.checks.get(spec__platform="PC").status == "retest"
    assert current.checks.get(spec__platform="PC").requested_tester == qa.actor
    assert current.checks.get(spec__platform="Xbox").status == "untested"
    post(qa, "passed", {**fields, **DETAILS}, 409)
    old = qa.client.get(qa.path, {"build": fields["build_id"]}).data["build"]
    assert old["available"] is False
    assert {row["status"] for row in old["checks"]} == {"passed", "failed"}
    post(qa, "late report", {**fields, "actual": "Late note"})
    assert Record.objects.filter(action="late report", build=fields["build_id"]).exists()
    assert Build.objects.count() == 2


def test_redeploy_retains_verified_pass_without_fabricating_a_new_submission(qa):
    fields = add_check(qa)
    post(qa, "claim", fields)
    post(qa, "passed", {**fields, **DETAILS})
    source = Build.objects.get()
    specs = [{**SPEC, "action": f"Route {n}"} for n in range(30)]
    Check.objects.bulk_create([Check(build=source, spec=spec, signature=digest(spec)) for spec in specs])
    failed = source.checks.get(spec__action="Route 1")
    failed.status = Check.Status.FAILED
    failed.bug = qa.code
    failed.save()
    with (
        patch("plane.team.agents.agent_for", return_value=qa.actor),
        patch("plane.team.agents.prepare_review", return_value={"checks": [{**SPEC, "action": "Rejoin."}]}) as propose,
    ):
        for stamp in ("2026-12-11T06:04:59Z", "2026-12-11T14:16:49Z"):
            evidence = {**CANDIDATE, "deployed": stamp, "run": {}}
            qa.probe.side_effect = lambda *args, report=evidence: (deepcopy(report), "")
            current = refresh(qa.issue.pk)
            prepare(current)
            assert current.prepared_at and not current.approved_at
            assert current.evidence["run"] == {}
            assert current.checks.count() == 31
            assert current.checks.filter(status=Check.Status.UNTESTED).count() == 29
            assert current.checks.get(status=Check.Status.RETEST).bug_id == qa.code.pk
            assert not current.records.filter(action="passed").exists()
            retained = current.records.get(action="carried")
            assert retained.actor == qa.actor
            assert retained.details["source_build"] == str(source.pk)
            assert retained.details["source_at"] == source.records.get(action="passed").at.isoformat()
            assert current.checks.get(status="passed").tester == qa.actor
        propose.assert_not_called()
    assert Build.objects.count() == 3
    assert source.checks.get(pk=fields["check_id"]).status == Check.Status.PASSED
    assert source.records.filter(action="passed").exists()
    assert qa.client.get(qa.path).data["summary"] == {"untested": 29, "retest": 1, "passed": 1}


def test_pending_inherited_plan_recovers_without_dropping_an_open_lead_question(qa):
    fields = add_check(qa)
    question = "Which controller layout?"
    Build.objects.filter(pk=fields["build_id"]).update(questions=question)
    qa.probe.side_effect = lambda *args: ({**deepcopy(CANDIDATE), "deployed": "2026-12-11T06:04:59Z"}, "")
    current = refresh(qa.issue.pk)
    assert current.questions == question
    # Existing deployments can be waiting indefinitely on a failed generation job.
    Build.objects.filter(pk=current.pk).update(prepared_at=None, questions="")
    recovered = refresh(qa.issue.pk)
    assert recovered.pk == current.pk and recovered.prepared_at and recovered.questions == question
    post(qa, "claim", {"build_id": str(current.pk), "check_id": str(current.checks.get().pk)}, 409)


def test_changed_candidate_can_add_coverage_without_exceeding_the_lead_limit(qa):
    add_check(qa)
    source = Build.objects.get()
    specs = [{**SPEC, "action": f"Route {n}"} for n in range(98)]
    Check.objects.bulk_create([Check(build=source, spec=spec, signature=digest(spec)) for spec in specs])
    qa.probe.side_effect = lambda *args: ({**deepcopy(CANDIDATE), "res": "e" * 40}, "")
    current = refresh(qa.issue.pk)
    assert not current.prepared_at
    additions = [{**SPEC, "platform": platform} for platform in ("Xbox", "Mobile")]
    with (
        patch("plane.team.agents.agent_for", return_value=qa.actor),
        patch("plane.team.agents.prepare_review", return_value={"checks": additions}) as propose,
    ):
        prepare(current)
    previous = propose.call_args.args[1]["previous_checks"]
    assert len(previous) == 99 and "Route 97" in {item["action"] for item in previous}
    current.refresh_from_db()
    assert current.checks.count() == 100 and current.questions
    assert current.checks.get(spec__platform="Xbox").status == Check.Status.UNTESTED


def test_fresh_verification_needed_and_replay_is_safe(qa):
    fields = add_check(qa)
    post(qa, "claim", fields)
    qa.probe.side_effect = lambda *args: ({"prs": []}, "Server offline")
    post(qa, "passed", {**fields, **DETAILS}, 409)
    assert Check.objects.get().status == "claimed"
    qa.probe.side_effect = lambda *args: (deepcopy(CANDIDATE), "")
    post(qa, "passed", {**fields, **DETAILS})
    assert Build.objects.count() == 1
    post(qa, "passed", {**fields, **DETAILS}, 409)
    assert Record.objects.filter(action="passed").count() == 1


def test_release_needs_human_decision_and_no_implicit_publication(qa):
    fields = add_check(qa)
    draft = {
        **fields,
        "change": "Restored inventory on reconnect.",
        "version": "v1",
        "target": "BETA",
        "baseline": "v0",
    }
    post(qa, "approve", fields, 409)
    post(qa, "draft", draft, 409)
    post(qa, "exception", fields, 400)
    post(qa, "exception", {**fields, "actual": "Separate console ticket."})
    post(qa, "approve", fields)
    response = post(qa, "draft", draft)
    release = response["build"]["release"]
    assert release["changes"][0]["exceptions"] == 1
    assert release["changes"][0]["beh"] == CANDIDATE["beh"]
    assert draft["change"] in release["discord"]
    assert not release["milestones"]
    assert Build.objects.get().approved_at <= timezone.now()
    assert not Record.objects.filter(action="announced").exists()
    payload = {
        **fields,
        "version_at": release["updated_at"].isoformat().replace("+00:00", "Z"),
        "detail": "Reviewed v1",
    }
    saved = post(qa, "release approved", payload)
    assert saved["build"]["release"]["milestones"][0]["current"]
    post(qa, "blog published", payload, 400)
    change = {**draft, "notes": "Review console coverage.", "version_at": payload["version_at"]}
    revised = post(qa, "draft", change)
    assert not revised["build"]["release"]["milestones"][0]["current"]
    post(qa, "deployed", payload, 409)


@pytest.mark.django_db(transaction=True)
def test_two_humans_cannot_claim_the_same_check(qa):
    fields = add_check(qa)
    other, _ = member(qa, 20)
    barrier = Barrier(2)

    def compete(actor):
        try:
            client = APIClient()
            client.force_authenticate(user=actor)
            barrier.wait(timeout=10)
            response = client.post(qa.path, {**fields, "action": "claim"}, format="json")
            return response.status_code
        finally:
            connections.close_all()

    with ThreadPoolExecutor(max_workers=2) as pool:
        assert sorted(pool.map(compete, [qa.actor, other])) == [200, 409]
    assert Record.objects.filter(action="claim").count() == 1


def test_agent_prepares_once_from_shared_context_and_cannot_pass_for_humans(qa):
    shared = Room.objects.create(workspace=qa.workspace, project=qa.project, issue=qa.issue, kind="issue")
    private = Room.objects.create(workspace=qa.workspace, project=qa.project, kind="direct")
    Message.objects.create(room=shared, author=qa.actor, text="Use a fresh pack.")
    Message.objects.create(room=shared, author=qa.actor, text="Obsolete decision", deleted=True)
    Message.objects.create(room=private, author=qa.actor, text="Private conversation")
    Brief.objects.create(
        workspace_id=qa.workspace.id, project_id=qa.project.id, issue=qa.issue, outcome="Restore inventory"
    )
    Brief.objects.create(workspace_id=qa.workspace.id, project_id=uuid4(), issue=qa.code, outcome="Old project")
    enroll(qa.issue, explicit=True)
    build = refresh(qa.issue.pk)
    proposal = {"checks": [{**SPEC, "status": "passed"}, SPEC], "risks": "Console joins"}
    with (
        patch("plane.team.agents.agent_for", return_value=qa.actor),
        patch("plane.team.agents.prepare_review", return_value=proposal) as propose,
    ):
        prepare(build)
        prepare(Build.objects.get())
        assert propose.call_count == 1
        _, context, key = propose.call_args.args
        assert key == f"qa:{build.pk}"
        assert context["brief"][0]["outcome"] == "Restore inventory"
        assert len(context["brief"]) == 1
        assert [row["text"] for row in context["decisions"]] == ["Use a fresh pack."]
        assert context["build"]["beh"] == CANDIDATE["beh"]
    assert Check.objects.get().status == "untested"
    assert not Build.objects.get().approved_at


def test_checklist_knows_the_preview_and_excludes_private_artifacts(qa):
    enroll(qa.issue, explicit=True)
    evidence = deepcopy(CANDIDATE)
    evidence.update(
        installed_res="b" * 7,
        resource_source="branch",
        pins={"data": "c" * 40, "sdk": "d" * 40, "internal": "omit"},
        run={"id": "run-pr-87-8", "coverage": "time only", "counts": {"passed": 6}, "artifacts": [{"index": 1}]},
    )
    qa.probe.side_effect = lambda *args: (evidence, "")
    build = refresh(qa.issue.pk)
    with (
        patch("plane.team.agents.agent_for", return_value=qa.actor),
        patch("plane.team.agents.prepare_review", return_value={"checks": [SPEC]}) as propose,
    ):
        prepare(build)
    _, context, _ = propose.call_args.args
    preview = context["build"]
    assert preview["checked_at"] and preview["server"] == "PR-87"
    assert preview["resource_source"] == "branch" and preview["installed_res"] == "b" * 7
    assert preview["pins"] == {"data": "c" * 40, "sdk": "d" * 40}
    assert preview["run"]["coverage"] == "time only" and preview["run"]["counts"] == {"passed": 6}
    assert "artifacts" not in preview["run"]
    change = context["changes"][0]
    assert (change["role"], change["number"], change["branch"]) == ("beh", 87, "example")
    assert "author" not in change and "url" not in change
    assert context["build"]["join"] == "Hub → PR-87"


@pytest.mark.parametrize(
    ("draft", "expected"),
    [("None.", ""), ("No open questions", ""), ("None. Which items unlock?", "None. Which items unlock?")],
)
def test_only_an_actual_decision_holds_qa_invitations(qa, draft, expected):
    enroll(qa.issue, explicit=True)
    build = refresh(qa.issue.pk)
    with (
        patch("plane.team.agents.agent_for", return_value=qa.actor),
        patch("plane.team.agents.prepare_review", return_value={"checks": [SPEC], "questions": draft}),
    ):
        prepare(build)
    build.refresh_from_db()
    assert build.questions == expected
    assert build.checks.get().status == Check.Status.UNTESTED


def test_superseded_agent_response_is_discarded(qa):
    enroll(qa.issue, explicit=True)
    build = refresh(qa.issue.pk)

    def reply(*args):
        qa.probe.side_effect = lambda *args: ({**deepcopy(CANDIDATE), "res": "f" * 40}, "")
        refresh(qa.issue.pk)
        return {"checks": [SPEC]}

    with (
        patch("plane.team.agents.agent_for", return_value=qa.actor),
        patch("plane.team.agents.prepare_review", side_effect=reply),
    ):
        prepare(build)
    assert not Check.objects.exists()


def test_enrolled_qa_and_qualified_reminders_only(qa, monkeypatch):
    fields = add_check(qa)
    tester, client = member(qa)
    assert client.get(qa.base).data == []
    post(qa, "claim", fields, 403, client)
    room = Room.objects.create(workspace=qa.workspace, project=qa.project, purpose="qa", kind="group")
    Participant.objects.create(room=room, user=tester)
    Participant.objects.create(room=room, user=qa.actor)
    assert client.get(qa.base).data[0]["open_checks"] == 1
    profile = Profile.objects.create(workspace=qa.workspace, user=tester, devices=["Xbox"])
    enabled = {"owner": "team", "repositories": {"beh": "engine", "res": "assets"}, "notifications": True}
    monkeypatch.setenv("TEAM_QA_PROJECTS", json.dumps({str(qa.project.id): enabled}))
    now = datetime(2026, 12, 21, 14, tzinfo=tz.utc)
    build_id = fields["build_id"]
    Build.objects.filter(id=build_id).update(prepared_at=now - timedelta(hours=3))
    Review.objects.filter(pk=qa.issue.pk).update(checked_at=now)
    with (
        patch("plane.team.agents.agent_for", return_value=qa.actor),
        patch("plane.team.agents.post_group", return_value=True) as group,
        patch("plane.team.delivery.notify", return_value=True) as notify,
        patch("plane.teamqa.notices.timezone.now", return_value=now) as clock,
    ):
        coordinate(build_id)
        coordinate(build_id)
        assert group.call_count == 1
        assert SPEC["action"] in group.call_args.args[3]
        assert notify.call_count == 2
        assert Notice.objects.filter(key__contains="unclaimed").count() == 0
        profile.devices = ["PC"]
        profile.save()
        Review.objects.filter(pk=qa.issue.pk).update(paused=True)
        coordinate(build_id)
        assert notify.call_count == 2
        Review.objects.filter(pk=qa.issue.pk).update(paused=False)
        clock.return_value = now + timedelta(minutes=119)
        Review.objects.filter(pk=qa.issue.pk).update(checked_at=clock.return_value)
        coordinate(build_id)
        assert notify.call_count == 2
        clock.return_value = now + timedelta(minutes=120)
        coordinate(build_id)
        coordinate(build_id)
        assert notify.call_count == 3
        assert notify.call_args.args[2] == str(tester.id)
        post(qa, "claim", fields, client=client)
        assert client.get(qa.base).data[0]["mine"] == 1
        Participant.objects.filter(user=tester).delete()
        coordinate(build_id)
        assert Check.objects.get().status == "untested"
        assert client.get(qa.base).data == []


def test_pending_qa_retries_invitation_before_the_reminder_clock_starts(qa, monkeypatch):
    fields = add_check(qa)
    tester, _ = member(qa)
    room = Room.objects.create(workspace=qa.workspace, project=qa.project, purpose="qa", kind="group")
    Participant.objects.create(room=room, user=tester)
    Profile.objects.create(workspace=qa.workspace, user=tester, timezone="UTC", devices=["PC"])
    enabled = {"owner": "team", "repositories": {"beh": "engine", "res": "assets"}, "notifications": True}
    monkeypatch.setenv("TEAM_QA_PROJECTS", json.dumps({str(qa.project.pk): enabled}))
    friday = datetime(2026, 12, 18, 16, tzinfo=tz.utc)
    build_id = fields["build_id"]
    Build.objects.filter(pk=build_id).update(prepared_at=friday - timedelta(days=1))
    with (
        patch("plane.team.agents.agent_for", return_value=qa.actor),
        patch("plane.team.agents.post_group", return_value=True),
        patch("plane.team.delivery.notify", side_effect=lambda *args: args[2] != str(tester.pk)) as notify,
        patch("plane.teamqa.notices.timezone.now", return_value=friday) as clock,
    ):
        def check_at(when):
            clock.return_value = when
            Review.objects.filter(pk=qa.issue.pk).update(checked_at=when)
            coordinate(build_id)
            return [call.args[6].split(":")[2] for call in notify.call_args_list if call.args[2] == str(tester.pk)]

        assert check_at(friday) == ["initial"]
        notify.side_effect = None
        notify.return_value = True
        assert check_at(friday + timedelta(minutes=30)) == ["initial", "initial"]
        monday = friday.replace(day=21, hour=10, minute=29)
        assert check_at(monday) == ["initial", "initial"]
        assert check_at(monday + timedelta(minutes=1)) == ["initial", "initial", "unclaimed"]


def test_pending_qa_rechecks_recipient_and_work_before_delivery(qa, monkeypatch):
    fields = add_check(qa)
    tester, client = member(qa)
    room = Room.objects.create(workspace=qa.workspace, project=qa.project, purpose="qa", kind="group")
    Participant.objects.create(room=room, user=tester)
    qa.project.project_lead = qa.actor
    qa.project.save()
    profile = Profile.objects.create(workspace=qa.workspace, user=tester, timezone="UTC", devices=["PC"])
    enabled = {"owner": "team", "repositories": {"beh": "engine", "res": "assets"}, "notifications": True}
    monkeypatch.setenv("TEAM_QA_PROJECTS", json.dumps({str(qa.project.pk): enabled}))
    now = datetime(2026, 12, 21, 14, tzinfo=tz.utc)
    build_id = fields["build_id"]
    builds = Build.objects.filter(pk=build_id)
    reviews = Review.objects.filter(pk=qa.issue.pk)
    builds.update(prepared_at=now - timedelta(days=3), questions="Where should we test?")
    reviews.update(checked_at=now)
    with (
        patch("plane.team.agents.agent_for", return_value=qa.actor),
        patch("plane.team.agents.post_group", return_value=True),
        patch("plane.team.delivery._gated", return_value=False) as gated,
        patch("plane.teamqa.notices.timezone.now", return_value=now) as clock,
    ):
        coordinate(build_id)
        question = Alert.objects.get(kind="qa")
        assert question.recipient_id == qa.actor.id and delivery._suppress_reason(question) is None
        post(qa, "clarify", {**fields, "answer": "Use the hub."})
        assert delivery._suppress_reason(question) == "qa_closed"
        coordinate(build_id)
        coordinate(build_id)
        alerts = Alert.objects.filter(recipient=tester, kind="qa")
        initial = alerts.get()
        assert ":initial:" in initial.key and delivery._suppress_reason(initial) is None
        reviews.update(paused=True)
        assert delivery._suppress_reason(initial) == "qa_closed"
        reviews.update(paused=False)
        builds.update(superseded_at=now)
        assert delivery._suppress_reason(initial) == "qa_closed"
        builds.update(superseded_at=None)
        Participant.objects.filter(room=room, user=tester).delete()
        assert delivery._suppress_reason(initial) == "qa_closed"
        Participant.objects.create(room=room, user=tester)
        clock.return_value += timedelta(hours=2)
        reviews.update(checked_at=clock.return_value)
        coordinate(build_id)
        reminder = alerts.get(key__contains=":unclaimed:")
        assert delivery._suppress_reason(reminder) is None
        profile.devices = ["Xbox"]
        profile.save()
        assert delivery._suppress_reason(reminder) == "qa_closed"
        profile.devices = ["PC"]
        profile.save()
        post(qa, "claim", fields, client=client)
        gated.return_value = True
        with patch("plane.team.delivery._send_email") as email, patch("plane.team.delivery._send_push") as push:
            for alert in (initial, reminder):
                assert delivery._deliver_alert(alert.pk)
                alert.refresh_from_db()
                assert alert.email_status == alert.push_status == "skipped"
                assert alert.receipt["skipped"] == "qa_closed"
            email.assert_not_called()
            push.assert_not_called()


def test_link_existing_bug_by_identifier_and_recheck_device(qa):
    fields = add_check(qa)
    post(qa, "claim", fields)
    bug = Issue.objects.create(project=qa.project, name="Open regression", state=qa.issue.state)
    payload = {**fields, "actual": "Inventory disappeared", "bug_identifier": f"PRJ-{bug.sequence_id}"}
    post(qa, "failed", payload, 400)
    post(qa, "failed", {**payload, **DETAILS, "bug_identifier": f"OTH-{bug.sequence_id}"}, 400)
    result = post(qa, "failed", {**payload, **DETAILS})
    assert result["build"]["checks"][0]["bug"]["id"] == bug.id
    assert IssueRelation.objects.filter(issue=qa.issue, related_issue=bug, relation_type="blocked_by").count() == 1


def test_unconfigured_project_never_follows_input_links(qa, monkeypatch):
    monkeypatch.setenv("TEAM_QA_PROJECTS", "{}")
    assert qa.client.get(qa.path).data == {"enabled": False, "related": []}
    post(qa, "track", {}, 404)
    qa.probe.assert_not_called()


def test_asset_work_needs_linked_res_and_passing_resource_ci(qa):
    assets = Issue.objects.create(project=qa.project, name="Assets", state=qa.code.state)
    ModuleIssue.objects.create(project=qa.project, issue=assets, module=qa.module)
    FlowStep.objects.create(module=qa.module, issue=assets, key="assets")
    enroll(qa.issue, explicit=True)
    assert refresh(qa.issue.pk) is None
    assert "Link the RES" in Review.objects.get().reason
    candidate = deepcopy(CANDIDATE)
    companion = {
        **candidate["prs"][0],
        "role": "res",
        "head": candidate["res"],
        "repo": "assets",
        "number": 4,
        "url": "https://git.example/team/assets/pulls/4",
    }
    candidate["prs"].append(companion)
    IssueLink.objects.create(issue=assets, project=qa.project, url=companion["url"])
    qa.probe.side_effect = lambda *args: (deepcopy(candidate), "")
    fields = add_check(qa)
    post(qa, "claim", fields)
    post(qa, "passed", {**fields, **DETAILS})
    post(qa, "approve", fields, 409)
    companion["ci"] = "success"
    assert post(qa, "approve", fields)["build"]["approved_at"]


def test_previous_bot_artifacts_stay_bound_to_their_own_run(qa):
    candidate = deepcopy(CANDIDATE)
    previous = "run-pr-87-41234"
    candidate["run"] = {"id": previous, "artifacts": [{"kind": "screenshot", "index": 0}]}
    qa.probe.side_effect = lambda *args: (deepcopy(candidate), "")
    fields = add_check(qa)
    candidate["run"]["id"] = "run-pr-87-61234"
    refresh(qa.issue.id)
    data = qa.client.get(qa.path).data["build"]
    assert data["previous_runs"][0]["id"] == previous
    root = f"{qa.path}builds/{fields['build_id']}/runs/"
    asset = f"{root}{previous}/artifacts/0/"
    with patch("plane.teamqa.views.load_artifact", return_value=(BytesIO(b"example"), "image/png")) as getter:
        assert qa.client.get(f"{root}run-pr-87-7777/artifacts/0/").status_code == 404
        assert qa.client.get(f"{root}{previous}/artifacts/1/").status_code == 404
        getter.assert_not_called()
        result = qa.client.get(asset)
        assert result.status_code == 200
        assert result["Cache-Control"] == "private, no-store"
        assert b"".join(result.streaming_content) == b"example"
        getter.assert_called_once_with(previous, 0, "screenshot")
        ProjectMember.objects.filter(project=qa.project, member=qa.actor).update(is_active=False)
        assert qa.client.get(asset).status_code in (403, 404)
        assert getter.call_count == 1


def test_retest_invites_original_tester_once_without_reposting_to_group(qa, monkeypatch):
    fields = add_check(qa)
    tester, client = member(qa)
    room = Room.objects.create(workspace=qa.workspace, project=qa.project, purpose="qa", kind="group")
    Participant.objects.create(room=room, user=tester)
    Participant.objects.create(room=room, user=qa.actor)
    enabled = {
        "owner": "team",
        "repositories": {"beh": "engine", "res": "assets"},
        "notifications": True,
        "reminder_minutes": 0,
    }
    monkeypatch.setenv("TEAM_QA_PROJECTS", json.dumps({str(qa.project.id): enabled}))
    with (
        patch("plane.team.agents.agent_for", return_value=qa.actor),
        patch("plane.team.agents.post_group", return_value=True) as group,
        patch("plane.team.delivery.notify", return_value=True) as notify,
    ):
        coordinate(fields["build_id"])
        post(qa, "claim", fields, client=client)
        post(qa, "failed", {**fields, **DETAILS, "actual": "Empty inventory."}, client=client)
        coordinate(fields["build_id"])
        assert Notice.objects.filter(key__contains="failure").count() == 1
        notify.reset_mock()
        updated = deepcopy(CANDIDATE)
        updated["prs"][0]["head"] = updated["beh"] = "e" * 40
        qa.probe.side_effect = lambda *args: (deepcopy(updated), "")
        build = refresh(qa.issue.pk)
        coordinate(build.id)
        coordinate(build.id)
        assert group.call_count == 1
        assert notify.call_count == 1
        assert notify.call_args.args[2] == str(tester.pk)
        assert "retest" in notify.call_args.args[4]
        Review.objects.filter(pk=qa.issue.pk).update(reason="Server offline")
        coordinate(build.id)
        assert notify.call_count == 1


def test_merge_history_keeps_newer_qa_distinct(qa):
    fields = add_check(qa)
    post(qa, "claim", fields)
    post(qa, "passed", {**fields, **DETAILS})
    post(qa, "approve", fields)
    draft = {"change": "Inventory restoration.", "target": "BETA", "version": "v2", "baseline": "v1"}
    saved = post(qa, "draft", {**fields, **draft})["build"]["release"]
    newer = deepcopy(CANDIDATE)
    newer["prs"][0]["head"] = newer["beh"] = "c" * 40
    qa.probe.side_effect = lambda *args: (deepcopy(newer), "")
    build = refresh(qa.issue.pk)
    check = build.checks.get()
    assert check.status == "retest"
    assert check.requested_tester == qa.actor
    current = {"build_id": str(build.id), "check_id": str(check.id)}
    post(qa, "claim", current)
    post(qa, "passed", {**current, **DETAILS})
    post(qa, "approve", current)
    payload = {**draft, **current, "version_at": saved["updated_at"].isoformat()}
    post(qa, "draft", payload, 409)
    updated = post(qa, "draft", {**payload, "replace_id": fields["build_id"]})
    assert [row["id"] for row in updated["build"]["release"]["changes"]] == [build.id]
    assert Record.objects.filter(action="release build replaced").count() == 1
    assert Record.objects.filter(action="passed").count() == 2


def test_only_finished_code_review_yields_to_missing_preview(qa):
    step = FlowStep.objects.create(issue=qa.issue, module=qa.module, key="review", status=StepStatus.RUNNING)
    fields = add_check(qa)
    post(qa, "claim", fields)
    Review.objects.filter(pk=qa.issue.pk).update(reason="The server is offline.")
    with patch("plane.team.agents.agent_for", return_value=qa.actor):
        reconcile_state(qa.issue.pk)
        qa.issue.refresh_from_db()
        assert qa.issue.state.group == "started"
        FlowStep.objects.filter(pk=step.pk).update(status=StepStatus.DELIVERED)
        reconcile_state(qa.issue.pk)
        qa.issue.refresh_from_db()
        assert qa.issue.state.group == "unstarted"
        refresh(qa.issue.pk)
        reconcile_state(qa.issue.pk)
        qa.issue.refresh_from_db()
        assert qa.issue.state.group == "started"


def _queue_build(qa, issue):
    enroll(issue, explicit=True)
    build = refresh(issue.pk)
    path = f"{qa.base}{issue.pk}/"
    response = qa.client.post(path, {"action": "add", "build_id": str(build.pk), "spec": SPEC}, format="json")
    assert response.status_code == 200, response.data
    return build


def _build_queries(ctx):
    return [query["sql"] for query in ctx.captured_queries if "teamqa_build" in query["sql"]]


def test_held_questions_reach_only_leads_and_keep_paused_stale_and_query_bounds(qa):
    fields = add_check(qa)
    tester, client = member(qa)
    room = Room.objects.create(workspace=qa.workspace, project=qa.project, purpose="qa", kind="group")
    Participant.objects.create(room=room, user=tester)
    held = "Which route should we test?"
    post(qa, "claim", fields)
    Build.objects.filter(pk=fields["build_id"]).update(questions=held)
    assert client.get(qa.base).data == []
    post(qa, "claim", fields, 409, client)
    lead = qa.client.get(qa.base).data[0]
    assert lead["needs_answer"] is True and lead["available"] is True and lead["paused"] is False
    assert lead["mine"] == 1 and lead["open_checks"] == 0
    assert "questions" not in lead and held not in json.dumps(lead, default=str)
    Review.objects.filter(pk=qa.issue.pk).update(paused=True)
    paused = qa.client.get(qa.base).data[0]
    assert paused["available"] is False and paused["paused"] is True and paused["needs_answer"] is False
    assert paused["open_checks"] == 0
    Review.objects.filter(pk=qa.issue.pk).update(paused=False, checked_at=timezone.now() - timedelta(minutes=10))
    stale = qa.client.get(qa.base).data[0]
    assert stale["available"] is False and stale["paused"] is False and stale["needs_answer"] is False
    Review.objects.filter(pk=qa.issue.pk).update(checked_at=timezone.now())
    other = Issue.objects.create(project=qa.project, name="Review", state=qa.issue.state)
    ModuleIssue.objects.create(project=qa.project, issue=other, module=qa.module)
    second = _queue_build(qa, other)
    Build.objects.filter(pk=second.pk).update(questions=held)
    with CaptureQueriesContext(connection) as first:
        one = qa.client.get(qa.base).data
    third = Issue.objects.create(project=qa.project, name="Review", state=qa.issue.state)
    ModuleIssue.objects.create(project=qa.project, issue=third, module=qa.module)
    extra = _queue_build(qa, third)
    Build.objects.filter(pk=extra.pk).update(questions=held)
    with CaptureQueriesContext(connection) as grown:
        many = qa.client.get(qa.base).data
    assert {row["id"] for row in one} == {qa.issue.pk, other.pk}
    assert {row["id"] for row in many} == {qa.issue.pk, other.pk, third.pk}
    assert all(row["needs_answer"] and "questions" not in row for row in many)
    assert held not in json.dumps(many, default=str)
    assert all(row["open_checks"] == 0 for row in many)
    assert len(_build_queries(grown)) == len(_build_queries(first))
    assert len(grown.captured_queries) == len(first.captured_queries)
    post(qa, "release", fields)
    post(qa, "clarify", {**fields, "answer": "Use the north route."})
    opened = next(row for row in qa.client.get(qa.base).data if row["id"] == qa.issue.pk)
    assert opened["needs_answer"] is False and opened["open_checks"] == 1
    tester_row = client.get(qa.base).data[0]
    assert tester_row["id"] == qa.issue.pk and tester_row["needs_answer"] is False
    assert tester_row["open_checks"] == 1


def test_list_keeps_lead_roster_module_workflow_and_hides_unscoped_access(qa):
    add_check(qa)
    outsider = User.objects.create(username="lead", email="lead@example.invalid")
    WorkspaceMember.objects.create(workspace=qa.workspace, member=outsider, role=15)
    ProjectMember.objects.create(project=qa.project, member=outsider, role=15)
    lead_client = APIClient()
    lead_client.force_authenticate(user=outsider)
    assert lead_client.get(qa.base).data == []
    qa.module.lead = outsider
    qa.module.save()
    led = lead_client.get(qa.base).data
    assert len(led) == 1 and led[0]["id"] == qa.issue.pk and led[0]["name"] == f"Demo · {qa.issue.name}"
    qa.module.lead = None
    qa.module.save()
    other = Project.objects.create(workspace=qa.workspace, name="Other", identifier="OTH")
    foreign = Module.objects.create(project=other, name="Secret", status="in-progress", lead=outsider)
    ModuleIssue.objects.create(project=qa.project, issue=qa.issue, module=foreign)
    assert lead_client.get(qa.base).data == []
    ModuleIssue.objects.filter(issue=qa.issue, module=foreign).delete()
    tester, client = member(qa)
    room = Room.objects.create(workspace=qa.workspace, project=qa.project, purpose="qa", kind="group")
    Participant.objects.create(room=room, user=tester)
    assert client.get(qa.base).data[0]["id"] == qa.issue.pk
    FlowStep.objects.create(issue=qa.issue, module=qa.module, key="review", status=StepStatus.PAUSED)
    paused = qa.client.get(qa.base).data[0]
    assert paused["available"] is False and paused["needs_answer"] is False
    FlowStep.objects.filter(issue=qa.issue).update(status=StepStatus.RUNNING)
    qa.module.status = "paused"
    qa.module.save()
    assert qa.client.get(qa.base).data[0]["available"] is False
    qa.module.status = "in-progress"
    qa.module.save()
    done = State.objects.get(project=qa.project, group="completed")
    Issue.objects.filter(pk=qa.issue.pk).update(state=done)
    closed = qa.client.get(qa.base).data[0]
    assert closed["available"] is False
    Issue.objects.filter(pk=qa.issue.pk).update(state=qa.issue.state)
    Review.objects.filter(pk=qa.issue.pk).update(reason="Server offline")
    assert qa.client.get(qa.base).data[0]["available"] is False
    Review.objects.filter(pk=qa.issue.pk).update(reason="")
    with CaptureQueriesContext(connection) as first:
        one = client.get(qa.base).data
    extra = Issue.objects.create(project=qa.project, name="Review", state=qa.issue.state)
    ModuleIssue.objects.create(project=qa.project, issue=extra, module=qa.module)
    _queue_build(qa, extra)
    with CaptureQueriesContext(connection) as grown:
        many = client.get(qa.base).data
    assert len(one) == 1 and {row["id"] for row in many} == {qa.issue.pk, extra.pk}
    assert len(grown.captured_queries) == len(first.captured_queries)


def test_detail_loads_builds_once_and_reuses_review_availability(qa):
    fields = add_check(qa)
    with CaptureQueriesContext(connection) as ctx:
        data = qa.client.get(qa.path).data
    assert data["reason"] == data["build"]["reason"] == ""
    assert data["build"]["available"] is True
    build_selects = [
        query["sql"]
        for query in ctx.captured_queries
        if query["sql"].lstrip().upper().startswith("SELECT")
        and "teamqa_build" in query["sql"]
        and "teamqa_check" not in query["sql"]
        and "teamqa_record" not in query["sql"]
    ]
    assert len(build_selects) == 1
    flow_selects = [query["sql"] for query in ctx.captured_queries if "teamflow_flowstep" in query["sql"]]
    assert len(flow_selects) == 1
    Review.objects.filter(pk=qa.issue.pk).update(paused=True)
    paused = qa.client.get(qa.path).data
    assert paused["reason"] == paused["build"]["reason"] == "QA is paused by a project lead."
    assert paused["build"]["available"] is False
    Review.objects.filter(pk=qa.issue.pk).update(paused=False)
    qa.probe.side_effect = lambda *args: ({**deepcopy(CANDIDATE), "res": "c" * 40}, "")
    refresh(qa.issue.pk)
    old = qa.client.get(qa.path, {"build": fields["build_id"]}).data["build"]
    assert old["available"] is False and old["reason"] == "A newer preview replaced this build."


def test_configured_beta_review_can_be_claimed_and_rechecks_the_live_deployment(qa, monkeypatch):
    from plane.teamqa.preview import observe

    beta = {"beh": "c" * 40, "res": "d" * 40}
    config = {
        "owner": "team",
        "repositories": {"beh": "engine", "res": "assets"},
        "notifications": True,
        "beta_reviews": {str(qa.issue.id): beta},
    }
    monkeypatch.setenv("TEAM_QA_PROJECTS", json.dumps({str(qa.project.id): config}))
    IssueLink.objects.create(issue=qa.issue, project=qa.project, url="https://git.example/team/assets/pulls/4")
    IssueLink.objects.create(issue=qa.issue, project=qa.project, url="https://git.example/team/engine/pulls/87")
    # The predecessor feature and its links must remain available on the sibling.
    IssueLink.objects.create(issue=qa.code, project=qa.project, url="https://git.example/team/engine/pulls/86")
    behavior = {**CANDIDATE["prs"][0], "state": "merged", "merge_sha": beta["beh"], "preview": False}
    resource = {
        **behavior,
        "role": "res",
        "repo": "assets",
        "number": 4,
        "url": "https://git.example/team/assets/pulls/4",
        "head": "b" * 40,
        "merge_sha": beta["res"],
        "ci": "success",
    }
    server = {
        "type": "beta",
        "name": "BETA",
        "branch": "main",
        "resBranch": "main",
        "status": "running",
        "behRevision": beta["beh"],
        "resRevision": beta["res"],
        "updatedAt": CANDIDATE["deployed"],
    }
    qa.probe.side_effect = observe

    def manager(client, service, path):
        assert service == "MANAGER"
        if path == "/dev-servers":
            return {"servers": [server]}
        assert path == "/dev-servers/beta/tests"
        return {"runs": []}

    with (
        patch("plane.teamqa.preview._record_pr", side_effect=lambda client, config, role, *args: {
            "beh": behavior, "res": resource,
        }[role]),
        patch("plane.teamqa.preview._json", side_effect=manager),
        patch("plane.teamqa.preview._pins", return_value={"data": "e" * 40, "showdown": "f" * 40, "sdk": "a" * 40}),
        patch("plane.team.agents.agent_for", return_value=qa.actor),
        patch("plane.team.agents.post_group", return_value=True) as group,
        patch("plane.team.delivery.notify", return_value=True) as notify,
    ):
        fields = add_check(qa)
        tester, client = member(qa)
        room = Room.objects.create(workspace=qa.workspace, project=qa.project, purpose="qa", kind="group")
        Participant.objects.create(room=room, user=tester)
        build = qa.client.get(qa.path).data["build"]
        assert build["server"] == "BETA" and build["available"] is True
        assert build["run"] == {}
        assert client.get(qa.base).data[0]["open_checks"] == 1
        coordinate(fields["build_id"])
        assert not group.called and not notify.called
        assert not Notice.objects.exists()
        post(qa, "claim", fields, client=client)
        server["behRevision"] = behavior["head"]
        post(qa, "passed", {**fields, **DETAILS}, 409, client)
        assert Check.objects.get().status == Check.Status.CLAIMED
        assert qa.client.get(qa.path).data["build"]["available"] is False
        server["behRevision"] = beta["beh"]
        assert refresh(qa.issue.id).pk == Build.objects.get().pk
        assert client.get(qa.path).data["build"]["available"] is True
        config.pop("beta_reviews")
        monkeypatch.setenv("TEAM_QA_PROJECTS", json.dumps({str(qa.project.id): config}))
        assert client.get(qa.path).data["build"]["available"] is False
        post(qa, "passed", {**fields, **DETAILS}, 409, client)


def test_changed_build_surfaces_prior_matching_pass_without_giving_credit(qa):
    fields = add_check(qa)
    post(qa, "claim", fields)
    post(qa, "passed", {**fields, **DETAILS})
    source = Record.objects.get(action="passed")
    qa.probe.side_effect = lambda *args: ({**deepcopy(CANDIDATE), "res": "c" * 40}, "")
    current = refresh(qa.issue.pk)
    result = qa.client.get(qa.path).data["build"]["checks"][0]
    assert result["status"] == "untested"
    assert str(result["previous_pass"]["id"]) == str(source.id)
    assert not current.records.filter(action__in=["carried", "passed"]).exists()


def test_proposals_cannot_duplicate_coverage_by_rewording_format_or_stage(qa):
    add_check(qa)
    qa.probe.side_effect = lambda *args: ({**deepcopy(CANDIDATE), "res": "d" * 40}, "")
    current = refresh(qa.issue.pk)
    checks = [{**SPEC, "action": "Join  from the hub", "target": "assets"}, {**SPEC, "platform": "Mobile"}]
    with (
        patch("plane.team.agents.agent_for", return_value=qa.actor),
        patch("plane.team.agents.prepare_review", return_value={"checks": checks}),
    ):
        prepare(current)
    assert sorted(current.checks.values_list("spec__platform", flat=True)) == ["Mobile", "PC"]


def test_beta_poll_tracks_installed_merges_and_reopens_only_affected_evidence(qa, monkeypatch):
    """Exercise the scheduled path, then recheck the same build as an ordinary tester."""
    from plane.teamqa import preview
    from plane.teamqa.connectors import Unavailable
    from plane.teamqa.service import still_current
    from plane.teamqa.tasks import synchronize_review

    seed = {"beh": "a" * 40, "res": "b" * 40}
    policy = {"areas": {"roles": ["beh:src/permissions.py"], "store": ["res:ui/store.json"]}, "checks": {}}
    config = {
        "owner": "team",
        "repositories": {"beh": "engine", "res": "assets"},
        "beta_reviews": {str(qa.issue.pk): seed},
        "beta_policy": policy,
    }

    def configure():
        monkeypatch.setenv("TEAM_QA_PROJECTS", json.dumps({str(qa.project.id): config}))

    configure()
    qa.probe.side_effect = preview.observe
    for repo, number in [("engine", 947), ("assets", 100)]:
        IssueLink.objects.create(
            issue=qa.issue, project=qa.project, url=f"https://git.example/team/{repo}/pulls/{number}"
        )
    sibling = IssueLink.objects.create(
        issue=qa.code, project=qa.project, url="https://git.example/team/engine/pulls/22"
    )
    server = {
        "name": "BETA",
        "type": "beta",
        "status": "running",
        "branch": "main",
        "resBranch": "main",
        "behRevision": seed["beh"],
        "resRevision": seed["res"][:7],
        "updatedAt": "2026-12-24T12:00:00Z",
    }
    merges = {947: seed["beh"], 100: seed["res"], 948: "c" * 40, 101: "d" * 40}
    pins = {"data": "e" * 40, "sdk": "f" * 40, "showdown": "1" * 40}

    def lookup(client, service, path):
        if path == "/dev-servers":
            return {"servers": [server.copy()]}
        if path == "/dev-servers/beta/tests":
            return {"runs": []}
        assert service == "FORGEJO"
        if "/git/commits/" in path:
            return {"sha": server["resRevision"][0] * 40}
        assert path.endswith("/pull")
        sha = path.split("/")[-2]
        return {
            "number": next(n for n, s in merges.items() if s == sha),
            "merged": True,
            "merge_commit_sha": sha,
            "base": {"ref": "main"},
        }

    def pull(client, config, role, number, *args):
        repo = config["repositories"][role]
        return {
            **CANDIDATE["prs"][0],
            "state": "merged",
            "preview": False,
            "role": role,
            "base_branch": "main",
            "repo": repo,
            "number": number,
            "merge_sha": merges[number],
            "head": f"{number:040x}",
            "url": f"https://git.example/team/{repo}/pulls/{number}",
        }

    monkeypatch.setattr(preview, "_json", lookup)
    monkeypatch.setattr(preview, "_record_pr", pull)
    monkeypatch.setattr(preview, "_pins", lambda *args: pins.copy())
    monkeypatch.setattr("plane.teamqa.beta._json", lookup)
    paths = {"beh": {"src/permissions.py"}, "res": {"ui/store.json"}}

    def diff(client, config, role, old, new):
        return paths[role] if old != new else set()

    monkeypatch.setattr("plane.teamqa.beta.changed_paths", diff)
    role = add_check(qa, {"action": "Test role refresh"})
    store = add_check(qa, {"action": "Buy from the store"})
    pending = add_check(qa, {"action": "Try the store on Xbox", "platform": "Xbox"})
    for fields in (role, store):
        post(qa, "claim", fields)
        post(qa, "passed", {**fields, **DETAILS})
    source = Build.objects.get(pk=role["build_id"])
    original = source.records.get(action="passed", test_case_id=store["check_id"])
    for fields, area in [(role, "roles"), (store, "store"), (pending, "store")]:
        policy["checks"][Check.objects.get(pk=fields["check_id"]).signature] = [area]
    seed["follow_main"] = True
    configure()
    assert refresh(qa.issue.pk).pk == source.pk
    assert source.records.filter(action="passed").count() == 2
    # No deployment, even if the forge already knows about a new merge.
    assert Build.objects.count() == 1
    server.update(behRevision=merges[948], updatedAt="2026-12-24T13:00:00Z")
    with patch("plane.teamqa.beta.changed_paths", side_effect=Unavailable("Comparison unavailable")):
        assert refresh(qa.issue.pk) is None
    assert Build.objects.count() == 1 and qa.issue.issue_link.filter(url__endswith="/947").exists()
    with patch("plane.teamqa.tasks.prepare", wraps=prepare), patch("plane.team.agents.prepare_review") as generator:
        synchronize_review(str(qa.issue.pk))
        assert not generator.called
    current = Build.objects.get(superseded_at=None)
    assert current.pk != source.pk and current.prepared_at and not current.approved_at
    assert current.checks.count() == 3
    assert current.checks.get(previous_id=role["check_id"]).status == "retest"
    assert current.checks.get(previous_id=store["check_id"]).status == "passed"
    assert current.checks.get(previous_id=pending["check_id"]).status == "untested"
    row = current.records.get(action="carried")
    assert row.actor == original.actor and row.details["source_record"] == str(original.pk)
    assert current.evidence["beta_impact"]["retests"] == [Check.objects.get(pk=role["check_id"]).signature]
    assert qa.issue.issue_link.filter(url__endswith="/948").count() == 1
    assert IssueLink.objects.get(pk=sibling.pk).url.endswith("/22")
    assert still_current(current.review, current)
    assert qa.client.get(qa.path).data["build"]["available"]
    post(qa, "claim", pending, 409)
    assert refresh(qa.issue.pk).pk == current.pk
    assert current.records.filter(action="carried").count() == 1
    from plane.teamqa.coverage import publish
    from plane.team.models import Update

    publish(current.review, current, {}, {}, qa.actor.pk)
    feed_count = Update.objects.filter(item=qa.issue, kind="qa").count()
    # A restart must retain the original receipt and avoid a second invitation.
    server.update(updatedAt="2026-12-24T14:00:00Z")
    restart = refresh(qa.issue.pk)
    assert restart.pk != current.pk
    publish(restart.review, restart, {}, {}, qa.actor.pk)
    assert Update.objects.filter(item=qa.issue, kind="qa").count() == feed_count
    assert restart.evidence["beta_impact"]["retests"] == []
    assert restart.records.get(action="carried").details["source_record"] == str(original.pk)
    server.update(resRevision="d" * 7, updatedAt="2026-12-24T15:00:00Z")
    resources = refresh(qa.issue.pk)
    assert resources.checks.get(spec__action="Buy from the store").status == "retest"
    assert resources.checks.count() == 3 and resources.records.filter(action="retest").count() == 1
    assert qa.issue.issue_link.filter(url__endswith="/101").exists()
    assert source.records.filter(action="passed").count() == 2
    assert not resources.records.filter(action__in=["passed", "QA approved"]).exists()
    # A runtime change without an updated timestamp is not a metadata-only poll.
    server["bdsVersion"] = "next-runtime"
    runtime = refresh(qa.issue.pk)
    assert runtime.pk != resources.pk
    assert runtime.evidence["game_version"] == "next-runtime"
    assert "build:game_version" in runtime.evidence["beta_impact"]["unmapped"]
    assert refresh(qa.issue.pk).pk == runtime.pk
    seed.pop("follow_main")
    configure()
    assert not qa.client.get(qa.path).data["build"]["available"]


def test_followed_build_never_promotes_invalid_results_or_repeats_retired_checks(qa):
    from plane.teamqa.preview import identity
    from plane.teamqa.service import _start_build

    fields = add_check(qa)
    source = Build.objects.get(pk=fields["build_id"])
    policy = {"areas": {"shop": [], "combat": []}, "checks": {}}
    for state in ["passed", "claimed", "failed", "blocked", "exception", "retest", "untested", "retired"]:
        spec = {**SPEC, "action": state}
        check = Check.objects.create(
            build=source,
            spec=spec,
            signature=digest(spec),
            tester=qa.actor,
            status=state if state != "retired" else "passed",
            revised_at=timezone.now() if state == "retired" else None,
        )
        policy["checks"][check.signature] = ["shop" if state == "failed" else "combat"]
        if state == "passed":
            Record.objects.create(
                build=source,
                test_case=check,
                actor=qa.actor,
                action="passed",
                details={**DETAILS, "device": "Xbox"},
            )
    source.approved_at = timezone.now()
    source.approved_by = qa.actor
    source.save()
    report = {**source.evidence, "deployed": "2026-12-24T11:00:00Z"}
    impact = {"areas": ["shop"], "unmapped": [], "files": 1}
    current = _start_build(source.review, report, identity(report), impact=impact, policy=policy)
    assert current.prepared_at and current.approved_at is None and current.approved_by is None
    statuses = {row.spec["action"]: row.status for row in current.checks.all()}
    assert "retired" not in statuses
    assert statuses["claimed"] == statuses["exception"] == statuses["passed"] == "untested"
    assert statuses["blocked"] == "blocked" and statuses["failed"] == statuses["retest"] == "retest"
    assert current.records.filter(action="retest").get().test_case.spec["action"] == "failed"
    assert not current.records.filter(action__in=["carried", "passed", "QA approved"]).exists()
    assert current.evidence["beta_impact"]["retests"] == [current.checks.get(spec__action="failed").signature]


def test_unclassified_change_routes_to_a_lead_instead_of_asking_every_tester(qa):
    from plane.teamqa.preview import identity
    from plane.teamqa.service import _start_build

    fields = add_check(qa)
    post(qa, "claim", fields)
    post(qa, "passed", {**fields, **DETAILS})
    source = Build.objects.get(pk=fields["build_id"])
    report = {**source.evidence, "deployed": "2026-12-24T11:00:00Z"}
    impact = {"areas": [], "unmapped": ["beh:new-file"], "files": 1}
    current = _start_build(source.review, report, identity(report), impact=impact, policy={"areas": {}, "checks": {}})
    assert current.questions and "beh:new-file" in current.questions
    assert current.checks.count() == 1 and current.checks.get().status == "untested"
    assert not current.records.filter(action__in=["retest", "carried"]).exists()
    assert source.records.filter(action="passed").count() == 1
