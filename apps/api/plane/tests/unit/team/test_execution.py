# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Regression coverage for team job execution: claim fence, replies, QA, drafts."""

import json
from datetime import timedelta
from unittest.mock import Mock
from uuid import uuid4, uuid5

import pytest
from django.utils import timezone

from plane.db.models import (
    DEFAULT_STATES,
    Issue,
    IssueAssignee,
    Project,
    ProjectMember,
    State,
    User,
    WorkspaceMember,
)
from plane.team import agents, inference, runtime, tasks
from plane.team.inference import Invalid, Unavailable
from plane.team.models import Agent, Job, Message, Participant, Profile, Room
from plane.teamqa.models import Build, Review

pytestmark = [pytest.mark.unit, pytest.mark.django_db]

INFERENCE_URL = "http://127.0.0.1:9/decide"
INFERENCE_SECRET = "team-inference-test-secret"
BASE = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
BLOB = "cccccccccccccccccccccccccccccccccccccccc"
VERIFIED_PR = "https://git.example.com/team/behavior/pulls/7"
FAKE_PR = "https://evil.example/not-a-real/pulls/99"
QA_CHECK = {
    "action": "Join from the hub.",
    "setup": "Use two disposable accounts.",
    "expected": "Start with the correct inventory.",
    "platform": "PC",
    "players": 2,
    "pack": "either",
    "save": "either",
    "target": "coding",
}
QA_OK = {
    "change": "Spawn inventory is granted.",
    "risks": "Cached packs may hide the grant.",
    "questions": "",
    "checks": [QA_CHECK],
}


def _user(name, *, bot=False):
    token = uuid4().hex[:10]
    return User.objects.create(
        email=f"{token}@exec.test",
        username=token,
        display_name=name,
        is_bot=bot,
    )


def _member(workspace, project, user, role=15):
    WorkspaceMember.objects.get_or_create(workspace=workspace, member=user, defaults={"role": role})
    ProjectMember.objects.get_or_create(project=project, member=user, workspace=workspace, defaults={"role": role})
    return user


def _states(project):
    for state in DEFAULT_STATES:
        State.objects.create(project=project, **state)


def _agent(workspace, project, owner, role, bot, permissions):
    user = _user(role.title(), bot=True)
    _member(workspace, project, user)
    profile = Profile.objects.create(workspace=workspace, user=user, role=role, timezone="UTC")
    agent = Agent.objects.create(
        profile=profile,
        owner=owner,
        role=role,
        space="space",
        bot=bot,
        paused=False,
        permissions=list(permissions),
        concurrency=2,
        daily_limit=30,
    )
    agent.projects.add(project)
    return agent


def _direct(workspace, project, left, right):
    room = Room.objects.create(
        workspace=workspace,
        project=project,
        creator=left,
        kind="direct",
        identity="direct:" + ":".join(sorted((str(left.id), str(right.id)))),
    )
    Participant.objects.create(room=room, user=left)
    Participant.objects.create(room=room, user=right)
    return room


def _job(agent, key, kind, **kwargs):
    return Job.objects.create(agent=agent, key=key, kind=kind, **kwargs)


def _reply_job(env, message, agent=None):
    agent = agent or env["chat"]
    return _job(
        agent,
        f"message:{message.pk}:{agent.pk}",
        "reply",
        project=env["project"],
        message=message,
        context={"version": message.edited_at.isoformat() if message.edited_at else None},
    )


def _run(job):
    tasks.execute(str(job.id))
    job.refresh_from_db()
    return job


def _replies(room, author):
    return list(Message.objects.filter(room=room, author=author, deleted=False).order_by("id"))


class FakeResponse:
    def __init__(self, status, payload):
        self.status_code = status
        if isinstance(payload, (bytes, bytearray)):
            self.content = bytes(payload)
        elif isinstance(payload, str):
            self.content = payload.encode()
        else:
            self.content = json.dumps(payload).encode()

    def json(self):
        return json.loads(self.content.decode())


class FakeClient:
    def __init__(self, handler):
        self.handler = handler
        self.calls = []

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def post(self, url, content=None, headers=None):
        self.calls.append({"url": url, "content": content, "headers": headers or {}})
        return self.handler(url, content, headers or {})


@pytest.fixture(autouse=True)
def no_network(monkeypatch):
    def boom(*args, **kwargs):
        raise AssertionError("real network is disabled in execution tests")

    monkeypatch.setattr("httpx.Client", boom)
    monkeypatch.setattr("plane.team.inference.httpx.Client", boom)
    monkeypatch.setattr("plane.team.repository.httpx.Client", boom)


@pytest.fixture
def env(workspace, create_user, monkeypatch, mock_redis):
    monkeypatch.setenv("TEAM_INFERENCE_ENABLED", "1")
    monkeypatch.setenv("TEAM_INFERENCE_URL", INFERENCE_URL)
    monkeypatch.setenv("TEAM_INFERENCE_SECRET", INFERENCE_SECRET)
    monkeypatch.setenv("TEAM_DELIVERY", "off")
    owner = create_user
    human = _user("Human")
    peer = _user("Peer")
    outsider = _user("Outsider")
    WorkspaceMember.objects.create(workspace=workspace, member=human, role=15)
    WorkspaceMember.objects.create(workspace=workspace, member=peer, role=15)
    WorkspaceMember.objects.create(workspace=workspace, member=outsider, role=15)
    project = Project.objects.create(
        name="Exec", identifier="EXE", workspace=workspace, created_by=owner, project_lead=owner
    )
    hidden = Project.objects.create(name="Hidden", identifier="HID", workspace=workspace, created_by=owner)
    _states(project)
    _states(hidden)
    ProjectMember.objects.create(project=project, member=owner, workspace=workspace, role=20)
    ProjectMember.objects.create(project=hidden, member=owner, workspace=workspace, role=20)
    _member(workspace, project, human)
    _member(workspace, project, peer)
    Profile.objects.create(workspace=workspace, user=owner, timezone="UTC")
    Profile.objects.create(workspace=workspace, user=human, timezone="UTC")
    chat = _agent(workspace, project, owner, "manager", "chat-bot", ["chat", "coordinate"])
    engineer = _agent(workspace, project, owner, "engineer", "eng-bot", ["work", "coordinate"])
    reviewer = _agent(workspace, project, owner, "reviewer", "rev-bot", ["review"])
    qa = _agent(workspace, project, owner, "qa", "qa-bot", ["qa"])
    room = _direct(workspace, project, human, chat.profile.user)
    issue = Issue.objects.create(name="Coding", project=project, workspace=workspace, created_by=owner)
    monkeypatch.setenv(
        "TEAM_QA_PROJECTS",
        json.dumps(
            {
                str(project.id): {
                    "owner": "team",
                    "repositories": {"beh": "behavior", "res": "resources"},
                    "drafts": True,
                    "allowed_paths": {"beh": ["src"], "res": ["packs"]},
                }
            }
        ),
    )
    return {
        "workspace": workspace,
        "owner": owner,
        "human": human,
        "peer": peer,
        "outsider": outsider,
        "project": project,
        "hidden": hidden,
        "chat": chat,
        "engineer": engineer,
        "reviewer": reviewer,
        "qa": qa,
        "room": room,
        "issue": issue,
    }


@pytest.fixture
def decide(monkeypatch):
    mock = Mock(return_value={"text": "Automated reply."})
    monkeypatch.setattr("plane.team.inference.decide", mock)
    monkeypatch.setattr("plane.team.runtime.inference.decide", mock)
    return mock


@pytest.mark.parametrize(
    "question",
    [
        "Are you doing anything?",
        "What are you working on right now?",
        "What work are you assigned in Exec right now? Include the item ID and distinguish assigned from running.",
    ],
)
def test_work_status_uses_agent_ownership_without_model_guessing(env, decide, question):
    agent = env["chat"]
    issue = env["issue"]
    IssueAssignee.objects.create(
        issue=issue, assignee=agent.profile.user, project=env["project"], workspace=env["workspace"]
    )
    Message.objects.create(room=env["room"], author=agent.profile.user, text="I have no current assignments.")
    incoming = Message.objects.create(room=env["room"], author=env["human"], text=question)
    job = _reply_job(env, incoming)
    decide.return_value = {"text": "That's assigned to you. I have no assigned items."}
    assert _run(job).status == "completed"
    response = _replies(env["room"], agent.profile.user)[-1]
    assert response.parent_id == incoming.id
    assert f"EXE-{issue.sequence_id}" in response.text
    assert "assigned to me" in response.text.lower()
    assert "running" in response.text.lower()
    assert "assigned to you" not in response.text.lower()
    assert not decide.called


def test_question_about_member_is_not_an_agent_status_request(env, decide):
    incoming = Message.objects.create(room=env["room"], author=env["human"], text="What work am I assigned?")
    assert _run(_reply_job(env, incoming)).status == "completed"
    decide.assert_called_once()


def test_named_project_question_cannot_reuse_the_last_projects_card(env, decide):
    Message.objects.create(
        room=env["room"], author=env["chat"].profile.user, text="I looked at OTHER-12 and an older estimate."
    )
    incoming = Message.objects.create(
        room=env["room"], author=env["human"], text="How many open items in Exec? What should the lead clarify?"
    )
    job = _reply_job(env, incoming)
    decide.return_value = {"text": "Record your decision in Planning (OTHER-12)."}
    assert _run(job).status == "completed"
    response = _replies(env["room"], env["chat"].profile.user)[-1]
    assert "OTHER-12" not in response.text
    assert "OTHER-12" not in str(decide.call_args.args[1])
    summary = decide.call_args.args[1]["shared_project_summary"]
    assert summary["project_details"][0]["unassigned"] == 1
    assert summary["project_details"][0]["inactive_only"] == 0


def test_status_with_no_shared_assignment_is_honest(env, decide):
    incoming = Message.objects.create(room=env["room"], author=env["human"], text="Are you working on anything?")
    assert _run(_reply_job(env, incoming)).status == "completed"
    response = _replies(env["room"], env["chat"].profile.user)[-1]
    assert "no active assignments" in response.text.lower()
    decide.assert_not_called()


def test_direct_reply_dropped_after_losing_one_of_two_shared_projects(env, decide):
    agent, room = env["chat"], env["room"]
    for person in (agent.profile.user, env["human"]):
        _member(env["workspace"], env["hidden"], person)
    agent.projects.add(env["hidden"])
    room.project = None
    room.save(update_fields=["project"])
    incoming = Message.objects.create(room=room, author=env["human"], text="What should we clarify in Exec?")
    job = _job(agent, f"message:{incoming.pk}:{agent.pk}", "reply", message=incoming, context={"version": None})

    def revoke(job, data, turn):
        assert data["shared_project_summary"]["project_codes"] == ["EXE"]
        ProjectMember.objects.filter(project=env["project"], member=env["human"]).update(is_active=False)
        return {"text": "The planning discussion is private to Exec."}

    decide.side_effect = revoke
    assert _run(job).status == "cancelled"
    decide.assert_called_once()
    assert not _replies(room, agent.profile.user)


def test_manager_distinguishes_former_owners_from_no_assignment(env, decide):
    IssueAssignee.objects.create(
        issue=env["issue"], assignee=env["peer"], project=env["project"], workspace=env["workspace"]
    )
    ProjectMember.objects.filter(project=env["project"], member=env["peer"]).update(is_active=False)
    incoming = Message.objects.create(room=env["room"], author=env["human"], text="Who needs owners in Exec?")
    assert _run(_reply_job(env, incoming)).status == "completed"
    project = decide.call_args.args[1]["shared_project_summary"]["project_details"][0]
    assert project["missing_owners"] == project["inactive_only"] == 1
    assert not project["unassigned"]


def test_mixed_request_and_other_languages_continue_to_the_model(env, decide):
    for query in ("What are you doing? How can I help?", "¿En qué estás trabajando?"):
        incoming = Message.objects.create(room=env["room"], author=env["human"], text=query)
        assert _run(_reply_job(env, incoming)).status == "completed"
    assert decide.call_count == 2


def test_status_lists_running_and_does_not_duplicate_sensitive_data(env, decide):
    agent = env["chat"]
    issue = env["issue"]
    Issue.objects.filter(pk=issue.id).update(name="Check https://files.example/x?sig=never-repeat")
    _job(
        agent,
        "work:active",
        "work",
        project=env["project"],
        issue=issue,
        status="running",
        due=timezone.now() + timedelta(minutes=2),
    )
    incoming = Message.objects.create(room=env["room"], author=env["human"], text="What's on your plate?")
    assert _run(_reply_job(env, incoming)).status == "completed"
    response = _replies(env["room"], agent.profile.user)[-1]
    assert "I’m working on" in response.text
    assert f"EXE-{issue.sequence_id}" in response.text
    assert "never-repeat" not in response.text
    decide.assert_not_called()


def test_direct_reply_uses_real_job_agent_room_and_owner(env, decide):
    incoming = Message.objects.create(room=env["room"], author=env["human"], text="Can you check spawn?")
    job = _reply_job(env, incoming)
    _run(job)
    assert job.status == "completed"
    assert job.attempts == 1
    assert job.agent_id == env["chat"].id
    assert env["chat"].owner_id == env["owner"].id
    posted = _replies(env["room"], env["chat"].profile.user)
    assert len(posted) == 1
    assert posted[0].text == "Automated reply."
    assert posted[0].parent_id == incoming.id
    assert posted[0].client_id == job.id
    decide.assert_called_once()
    payload = decide.call_args[0][1]
    assert payload["kind"] == "direct"
    assert payload["conversation"][-1]["text"] == "Can you check spawn?"


def test_agent_answer_stays_on_the_open_thread(env, decide):
    root = Message.objects.create(room=env["room"], author=env["human"], text="Which version?")
    followup = Message.objects.create(room=env["room"], author=env["human"], parent=root, text="For mobile?")
    _run(_reply_job(env, followup))
    answer = _replies(env["room"], env["chat"].profile.user)[0]
    assert answer.parent_id == root.pk


def test_duplicate_submit_returns_same_queued_job(env, decide):
    incoming = Message.objects.create(room=env["room"], author=env["human"], text="once")
    key = f"message:{incoming.pk}:{env['chat'].pk}"
    first = agents.submit(env["chat"], key, "reply", env["project"].id, None, {"version": None}, incoming, 0)
    second = agents.submit(env["chat"], key, "reply", env["project"].id, None, {"version": None}, incoming, 0)
    assert first.id == second.id
    assert Job.objects.filter(key=key).count() == 1
    _run(first)
    _run(first)
    first.refresh_from_db()
    assert first.status == "completed"
    assert first.attempts == 1
    assert len(_replies(env["room"], env["chat"].profile.user)) == 1
    decide.assert_called_once()


def test_stale_attempt_cannot_finish_after_reclaim(env, decide):
    incoming = Message.objects.create(room=env["room"], author=env["human"], text="fence")
    job = _reply_job(env, incoming)
    first = tasks.claim(job.id)
    assert first.attempts == 1
    Job.objects.filter(pk=job.id).update(due=timezone.now() - timedelta(seconds=1))
    second = tasks.claim(job.id)
    assert second.attempts == 2
    tasks.finish(first, "completed", {"message": 1, "text": "stale-worker"})
    job.refresh_from_db()
    assert job.status == "running"
    assert job.attempts == 2
    assert job.result.get("text") != "stale-worker"
    decide.assert_not_called()


def test_live_lease_is_not_stolen(env, decide):
    incoming = Message.objects.create(room=env["room"], author=env["human"], text="lease")
    job = _reply_job(env, incoming)
    claimed = tasks.claim(job.id)
    assert claimed.status == "running"
    tasks.execute(str(job.id))
    job.refresh_from_db()
    assert job.status == "running"
    assert job.attempts == 1
    assert _replies(env["room"], env["chat"].profile.user) == []
    decide.assert_not_called()


def test_crash_recovery_replays_same_reply_once(env, decide):
    incoming = Message.objects.create(room=env["room"], author=env["human"], text="recover")
    job = _reply_job(env, incoming)
    claimed = tasks.claim(job.id)
    Message.objects.create(
        room=env["room"],
        author=env["chat"].profile.user,
        client_id=claimed.id,
        text="Automated reply.",
        parent=incoming,
    )
    Job.objects.filter(pk=job.id).update(due=timezone.now() - timedelta(minutes=6), status="running")
    _run(job)
    assert job.status == "completed"
    assert job.attempts == 2
    posted = _replies(env["room"], env["chat"].profile.user)
    assert len(posted) == 1
    assert posted[0].client_id == job.id
    decide.assert_called_once()


def test_later_room_job_waits_for_earlier_message(env, decide):
    first_msg = Message.objects.create(room=env["room"], author=env["human"], text="first")
    second_msg = Message.objects.create(room=env["room"], author=env["human"], text="second")
    first = _reply_job(env, first_msg)
    second = _reply_job(env, second_msg)
    assert tasks.claim(second.id) is None
    second.refresh_from_db()
    assert second.status == "pending"
    assert second.attempts == 0
    _run(first)
    assert first.status == "completed"
    _run(second)
    assert second.status == "completed"
    texts = [row.text for row in _replies(env["room"], env["chat"].profile.user)]
    assert texts == ["Automated reply.", "Automated reply."]
    assert decide.call_count == 2
    assert decide.call_args_list[0][0][1]["conversation"][-1]["text"] == "first"
    assert decide.call_args_list[1][0][1]["conversation"][-1]["text"] == "second"


def test_paused_role_cancels_without_inference(env, decide):
    incoming = Message.objects.create(room=env["room"], author=env["human"], text="paused")
    job = _reply_job(env, incoming)
    env["chat"].paused = True
    env["chat"].save(update_fields=["paused"])
    _run(job)
    assert job.status == "cancelled"
    assert job.context == {}
    assert _replies(env["room"], env["chat"].profile.user) == []
    decide.assert_not_called()


def test_removed_chat_permission_cancels_reply(env, decide):
    incoming = Message.objects.create(room=env["room"], author=env["human"], text="no chat")
    job = _reply_job(env, incoming)
    env["chat"].permissions = ["coordinate"]
    env["chat"].save(update_fields=["permissions"])
    _run(job)
    assert job.status == "cancelled"
    assert _replies(env["room"], env["chat"].profile.user) == []
    decide.assert_not_called()


def test_human_member_leave_cancels_reply(env, decide):
    incoming = Message.objects.create(room=env["room"], author=env["human"], text="left")
    job = _reply_job(env, incoming)
    WorkspaceMember.objects.filter(workspace=env["workspace"], member=env["human"]).update(is_active=False)
    _run(job)
    assert job.status == "cancelled"
    assert _replies(env["room"], env["chat"].profile.user) == []
    decide.assert_not_called()


def test_owner_demotion_cancels_job(env, decide):
    incoming = Message.objects.create(room=env["room"], author=env["human"], text="owner")
    job = _reply_job(env, incoming)
    WorkspaceMember.objects.filter(workspace=env["workspace"], member=env["owner"]).update(role=15)
    _run(job)
    assert job.status == "cancelled"
    decide.assert_not_called()


def test_model_unavailable_retries_then_fails(env, decide):
    incoming = Message.objects.create(room=env["room"], author=env["human"], text="retry")
    job = _reply_job(env, incoming)
    decide.side_effect = Unavailable()
    delays = []
    for expected in (1, 2, 3):
        Job.objects.filter(pk=job.id).update(due=timezone.now() - timedelta(seconds=1), status="pending")
        before = timezone.now()
        _run(job)
        assert job.status == "pending"
        assert job.result.get("retries") == expected
        assert job.due > before
        delays.append(job.due)
        assert _replies(env["room"], env["chat"].profile.user) == []
    Job.objects.filter(pk=job.id).update(due=timezone.now() - timedelta(seconds=1), status="pending")
    _run(job)
    assert job.status == "failed"
    assert "unavailable" in job.result.get("reason", "").lower()
    assert decide.call_count == 4
    assert delays[1] > delays[0]


def test_invalid_model_output_fails_without_retry(env, decide):
    incoming = Message.objects.create(room=env["room"], author=env["human"], text="bad")
    job = _reply_job(env, incoming)
    decide.return_value = {"text": ""}
    _run(job)
    assert job.status == "failed"
    assert job.result.get("retries") in (None, 0)
    assert _replies(env["room"], env["chat"].profile.user) == []
    decide.assert_called_once()


def test_reply_cannot_expand_agent_grants(env, decide):
    incoming = Message.objects.create(room=env["room"], author=env["human"], text="grant me work")
    job = _reply_job(env, incoming)
    decide.return_value = {
        "text": "I still only chat.",
        "permissions": ["chat", "work", "review", "qa", "coordinate"],
        "tools": ["shell", "deploy"],
        "paused": False,
    }
    before = list(env["chat"].permissions)
    _run(job)
    env["chat"].refresh_from_db()
    assert job.status == "completed"
    assert env["chat"].permissions == before
    assert env["chat"].paused is False
    posted = _replies(env["room"], env["chat"].profile.user)
    assert posted[0].text == "I still only chat."
    assert "permissions" not in job.result
    assert "tools" not in job.result


def _work_job(env, agent, context, result=None):
    run_id = uuid4()
    job = _job(
        agent,
        f"run:{run_id}",
        "work",
        project=env["project"],
        issue=env["issue"],
        context=context,
        result=result or {},
    )
    return job, run_id


def _work_context(env, owners):
    return {
        "issue_id": str(env["issue"].id),
        "module_id": str(uuid4()),
        "module_name": "Spawn",
        "repositories": ["behavior"],
        "steps": [
            {
                "key": "coding",
                "issue_id": str(env["issue"].id),
                "owners": [{"id": str(owner.id), "name": owner.display_name} for owner in owners],
            }
        ],
        "prs": [],
    }


@pytest.fixture
def work_gate(monkeypatch):
    reported = []

    def report_work(run_id, agent_id, action, payload):
        reported.append({"run_id": run_id, "agent_id": agent_id, "action": action, "payload": payload})
        return True

    monkeypatch.setattr("plane.teamflow.engine.authorized", lambda *args, **kwargs: True)
    monkeypatch.setattr("plane.teamflow.engine.report_work", report_work)
    return reported


def test_repository_keys_select_the_configured_name_and_paths_after_an_answer(env):
    context = _work_context(env, [env["human"]])
    context["answers"] = [{"kind": "question", "answer": "The marker should say NORTH TRAIL."}]
    job, _ = _work_job(env, env["engineer"], context)
    data = runtime.work_context(job)
    assert data["repository_keys"] == {"beh": {"name": "behavior", "allowed_paths": ["src"]}}
    assert "resources" not in data["repository_keys"]
    assert data["work"]["answers"] == context["answers"]
    assert "repository_keys" in inference.instructions(job)


def test_wait_saves_draft_receipts_only_and_rechecks_head_for_same_task(env, monkeypatch, work_gate):
    monkeypatch.setenv("TEAM_QA_FORGEJO_URL", "https://git.example.com")
    context = _work_context(env, [env["human"]])
    draft = {"pr_url": VERIFIED_PR, "revision": BASE, "branch": "team/module-" + context["module_id"]}
    progress = {"drafts": {"beh": draft}, "observations": [{"source": "prior source"}], "turn": 3}
    first, _ = _work_job(env, env["engineer"], context, result=progress)
    first = tasks.claim(first.pk)
    complete, receipt = runtime.work(first, {"action": "waiting", "summary": "Awaiting the updated route icon."})
    assert complete
    assert receipt == {"outcome": "waiting", "module_id": context["module_id"], "drafts": {"beh": draft}}
    tasks.finish(first, "completed", receipt)
    second, _ = _work_job(env, env["engineer"], context)
    second = tasks.claim(second.pk)
    current = {"state": "open", "draft": True, "ref": BASE}

    def read(project_id, action, authorize):
        assert authorize() and action == {"repo": "beh", "pr": 7} and project_id == env["project"].id
        return current

    monkeypatch.setattr(runtime.repository, "read_repository", read)
    assert runtime.restore_drafts(second)
    assert second.result["drafts"] == {"beh": draft}
    assert second.result["refs"] == {"beh": [BASE]}
    assert "observations" not in second.result
    second.result = {}
    current["ref"] = BLOB
    assert not runtime.restore_drafts(second)
    assert "drafts" not in second.result
    current["ref"] = BASE
    current["draft"] = False
    assert not runtime.restore_drafts(second)
    second.context["repositories"] = ["resources"]
    assert not runtime.restore_drafts(second)
    second.context["module_id"] = str(uuid4())
    assert runtime.restore_drafts(second)
    assert "drafts" not in second.result


def test_engineer_draft_records_verified_pr_not_model_url(env, decide, work_gate, monkeypatch):
    context = _work_context(env, [env["human"], env["peer"]])
    job, _run_id = _work_job(
        env,
        env["engineer"],
        context,
        result={"turn": 1, "refs": {"beh": [BASE]}, "blobs": {"beh": {"src/app.py": BLOB}}},
    )
    decide.return_value = {
        "action": "draft",
        "repo": "beh",
        "base": BASE,
        "title": "Add spawn check",
        "summary": f"See {FAKE_PR}",
        "files": [{"path": "src/app.py", "content": "print('draft')\n", "sha": BLOB}],
        "more": False,
        "pr_url": FAKE_PR,
        "pr_urls": [FAKE_PR],
    }

    def create_draft(project_id, module_id, action, authorize):
        assert authorize() is True
        assert action.get("pr_url") == FAKE_PR
        return {"pr_url": VERIFIED_PR, "branch": f"team/module-{module_id}", "revision": BASE}

    monkeypatch.setattr("plane.team.runtime.repository.create_draft", create_draft)
    _run(job)
    assert job.status == "completed"
    assert job.result["drafts"]["beh"]["pr_url"] == VERIFIED_PR
    assert FAKE_PR not in json.dumps(job.result)
    delivered = [row for row in work_gate if row["action"] == "delivered"]
    assert delivered
    assert delivered[-1]["payload"]["pr_urls"] == [VERIFIED_PR]
    assert FAKE_PR not in json.dumps(delivered[-1]["payload"]["pr_urls"])


def test_reviewer_cannot_draft_or_invent_pr(env, decide, work_gate, monkeypatch):
    context = _work_context(env, [env["human"]])
    job, _run_id = _work_job(
        env,
        env["reviewer"],
        context,
        result={"turn": 1, "refs": {"beh": [BASE]}},
    )
    decide.return_value = {
        "action": "draft",
        "repo": "beh",
        "base": BASE,
        "title": "Nope",
        "summary": FAKE_PR,
        "files": [{"path": "src/app.py", "content": "x\n"}],
        "pr_url": FAKE_PR,
    }
    created = Mock(side_effect=AssertionError("reviewer must not draft"))
    monkeypatch.setattr("plane.team.runtime.repository.create_draft", created)
    _run(job)
    assert job.status == "failed"
    created.assert_not_called()
    assert FAKE_PR not in json.dumps(job.result)


def test_group_action_requires_coordinate_and_known_members(env, decide, work_gate):
    context = _work_context(env, [env["human"], env["peer"]])
    env["engineer"].permissions = ["work"]
    env["engineer"].save(update_fields=["permissions"])
    job, _run_id = _work_job(env, env["engineer"], context, result={"turn": 1})
    decide.return_value = {
        "action": "group",
        "members": [str(env["human"].id), str(env["peer"].id)],
        "text": "Need a joint decision.",
    }
    _run(job)
    assert job.status == "failed"
    assert not Room.objects.filter(identity=f"collaboration:{job.id}").exists()


def test_group_action_rejects_unknown_member(env, decide, work_gate):
    context = _work_context(env, [env["human"], env["peer"]])
    job, _run_id = _work_job(env, env["engineer"], context, result={"turn": 1})
    decide.return_value = {
        "action": "group",
        "members": [str(env["human"].id), str(env["outsider"].id)],
        "text": "Need a joint decision.",
    }
    _run(job)
    assert job.status == "failed"
    assert not Room.objects.filter(workspace=env["workspace"], kind="group").exists()


def test_group_action_creates_authorized_room(env, decide, work_gate):
    context = _work_context(env, [env["human"], env["peer"]])
    job, _run_id = _work_job(env, env["engineer"], context, result={"turn": 1})
    decide.return_value = {
        "action": "group",
        "members": [
            str(env["engineer"].profile.user_id),
            str(env["human"].id),
            str(env["peer"].id),
        ],
        "text": "Need a joint decision.",
    }
    _run(job)
    assert job.status == "pending"
    room = Room.objects.get(identity=f"collaboration:{job.id}")
    member_ids = set(room.participants.values_list("user_id", flat=True))
    assert env["human"].id in member_ids
    assert env["peer"].id in member_ids
    assert env["engineer"].profile.user_id in member_ids
    assert env["outsider"].id not in member_ids
    assert Message.objects.filter(room=room, text="Need a joint decision.").exists()


def _qa_build(env):
    review = Review.objects.create(issue=env["issue"], project=env["project"], workspace=env["workspace"], reason="")
    return Build.objects.create(review=review, fingerprint="f" * 64, evidence={"prs": []})


def test_qa_job_accepts_valid_checklist(env, decide, monkeypatch, django_capture_on_commit_callbacks):
    build = _qa_build(env)
    job = _job(
        env["qa"],
        f"qa:{build.id}",
        "qa",
        project=env["project"],
        issue=env["issue"],
        context={"feature": "Spawn", "build": {}},
    )
    decide.return_value = QA_OK
    refresh = Mock()
    monkeypatch.setattr("plane.teamqa.tasks.synchronize_review.delay", refresh)
    with django_capture_on_commit_callbacks(execute=True):
        _run(job)
        refresh.assert_not_called()
    refresh.assert_called_once_with(str(job.issue_id))
    assert job.status == "completed"
    assert job.result["checks"][0]["action"] == QA_CHECK["action"]
    assert job.result["change"] == QA_OK["change"]


def test_qa_job_can_leave_an_existing_checklist_unchanged(env, decide):
    build = _qa_build(env)
    job = _job(
        env["qa"],
        f"qa:{build.id}",
        "qa",
        project=env["project"],
        issue=env["issue"],
        context={"feature": "Spawn", "previous_checks": [QA_CHECK]},
    )
    decide.return_value = {**QA_OK, "checks": []}
    _run(job)
    assert job.status == "completed"
    assert job.result["checks"] == []


@pytest.mark.parametrize(
    "answer",
    [
        {"change": "x", "risks": "", "questions": "", "checks": []},
        {
            "change": "x",
            "risks": "",
            "questions": "",
            "checks": [{**QA_CHECK, "action": "Open https://evil.example/x"}],
        },
        {
            "change": "x",
            "risks": "",
            "questions": "",
            "checks": [{**QA_CHECK, "expected": "See <script>"}],
        },
        {
            "change": "x",
            "risks": "",
            "questions": "",
            "checks": [{**QA_CHECK, "platform": "Steam Deck"}],
        },
        {"text": "not a checklist"},
    ],
)
def test_qa_job_rejects_invalid_checklist(env, decide, answer):
    build = _qa_build(env)
    job = _job(
        env["qa"],
        f"qa:{build.id}",
        "qa",
        project=env["project"],
        issue=env["issue"],
        context={"feature": "Spawn"},
    )
    decide.return_value = answer
    _run(job)
    assert job.status == "failed"
    assert "checks" not in job.result


def test_qa_job_cancels_when_review_paused(env, decide):
    build = _qa_build(env)
    build.review.paused = True
    build.review.save(update_fields=["paused"])
    job = _job(
        env["qa"],
        f"qa:{build.id}",
        "qa",
        project=env["project"],
        issue=env["issue"],
        context={"feature": "Spawn"},
    )
    decide.return_value = QA_OK
    _run(job)
    assert job.status == "cancelled"
    decide.assert_not_called()


def test_inference_posts_pinned_operation_and_redacts_secrets(env, monkeypatch):
    incoming = Message.objects.create(
        room=env["room"],
        author=env["human"],
        text="token=super-secret-value see https://files.example/x?sig=abc",
    )
    job = _reply_job(env, incoming)
    claimed = tasks.claim(job.id)
    operation = str(uuid5(claimed.id, "0"))
    captured = {}

    def handler(url, content, headers):
        captured["url"] = url
        captured["headers"] = headers
        captured["payload"] = json.loads(content.decode())
        return FakeResponse(
            200,
            {"operation": captured["payload"]["operation"], "output": json.dumps({"text": "Noted."})},
        )

    client = FakeClient(handler)
    monkeypatch.setattr("plane.team.inference.httpx.Client", lambda **kwargs: client)
    data = runtime.reply_context(claimed)
    output = inference.decide(claimed, data, 0)
    assert output == {"text": "Noted."}
    assert captured["url"] == INFERENCE_URL
    assert captured["headers"]["Authorization"] == f"Bearer {INFERENCE_SECRET}"
    payload = captured["payload"]
    assert payload["bot"] == env["chat"].bot
    assert payload["space"] == env["chat"].space
    assert payload["operation"] == operation
    assert "permissions" not in payload
    assert "tools" not in payload
    blob = payload["input"]
    assert "super-secret-value" not in blob
    assert "sig=abc" not in blob
    assert "[sensitive content omitted]" in blob or "[private link omitted]" in blob


def test_inference_rejects_unsafe_url_and_mismatched_operation(env, monkeypatch):
    incoming = Message.objects.create(room=env["room"], author=env["human"], text="hi")
    job = _reply_job(env, incoming)
    claimed = tasks.claim(job.id)
    monkeypatch.setenv("TEAM_INFERENCE_URL", "http://example.com/decide")
    with pytest.raises(Invalid):
        inference.decide(claimed, {"kind": "direct", "conversation": []}, 0)

    monkeypatch.setenv("TEAM_INFERENCE_URL", INFERENCE_URL)

    def handler(url, content, headers):
        return FakeResponse(200, {"operation": "wrong", "output": json.dumps({"text": "Nope."})})

    monkeypatch.setattr("plane.team.inference.httpx.Client", lambda **kwargs: FakeClient(handler))
    with pytest.raises(Invalid):
        inference.decide(claimed, {"kind": "direct", "conversation": []}, 0)


def test_inference_maps_upstream_outage_without_leaking_body(env, monkeypatch):
    incoming = Message.objects.create(room=env["room"], author=env["human"], text="hi")
    job = _reply_job(env, incoming)
    claimed = tasks.claim(job.id)

    def handler(url, content, headers):
        return FakeResponse(503, {"error": "token=leak-this-body"})

    monkeypatch.setattr("plane.team.inference.httpx.Client", lambda **kwargs: FakeClient(handler))
    with pytest.raises(Unavailable) as caught:
        inference.decide(claimed, {"kind": "direct", "conversation": []}, 0)
    assert "leak-this-body" not in str(caught.value)
    assert INFERENCE_SECRET not in str(caught.value)


def test_reconcile_selects_due_active_jobs_only(env, monkeypatch):
    incoming = Message.objects.create(room=env["room"], author=env["human"], text="due")
    due = _reply_job(env, incoming)
    later_msg = Message.objects.create(room=env["room"], author=env["human"], text="later")
    later = _reply_job(env, later_msg)
    Job.objects.filter(pk=later.id).update(due=timezone.now() + timedelta(hours=1))
    done_msg = Message.objects.create(room=env["room"], author=env["human"], text="done")
    done = _reply_job(env, done_msg)
    Job.objects.filter(pk=done.id).update(status="completed")
    seen = []
    monkeypatch.setattr(agents, "enqueue", lambda job_id, countdown=0: seen.append(str(job_id)))
    tasks.reconcile()
    assert str(due.id) in seen
    assert str(later.id) not in seen
    assert str(done.id) not in seen



def test_large_reads_keep_small_supporting_files_and_revision_receipts(env):
    state = {}
    for path, size in (("small", 5500), ("large", 34000), ("target", 38000), ("target", 38000)):
        runtime.observe(state, {"kind": "file", "repo": "beh", "ref": BASE, "path": path, "sha": BASE,
                                "source": "x" * size, "truncated": False})
    job, _ = _work_job(env, env["engineer"], _work_context(env, [env["human"]]), result=state)
    data = runtime.work_context(job)
    assert [row["path"] for row in data["observations"]] == ["small", "target"]
    assert [row["path"] for row in data["recent_reads"]] == ["small", "large", "target"]
    assert all("source" not in row and row["ref"] == BASE for row in data["recent_reads"])


def test_reviewer_resumes_with_current_diff_before_asking_for_it(env, decide, work_gate, monkeypatch):
    context = _work_context(env, [env["human"]])
    context.update(prs=[{"url": VERIFIED_PR, "head": BASE, "ci": "pending"}], last_update="No patch available")
    job, _ = _work_job(env, env["reviewer"], context)
    diff = {"repo": "beh", "pr": 7, "ref": BASE, "files": [{"path": "src/app.py", "patch": "+print(1)"}]}
    read = Mock(return_value=diff)
    monkeypatch.setattr(runtime.repository, "read_repository", read)
    decide.return_value = {"action": "review", "summary": "Reviewed the updated test. CI pending."}
    _run(job)
    assert read.call_args.args[1] == {"action": "read", "repo": "beh", "pr": 7}
    assert decide.call_args.args[1]["observations"] == [diff]
    assert job.status == "completed" and job.result["heads"] == {"beh/7": BASE}
    assert work_gate[-1]["action"] == "delivered"


def test_prefetch_rejects_new_heads_before_inference(env, decide, work_gate, monkeypatch):
    context = _work_context(env, [env["human"]])
    context["prs"] = [{"url": VERIFIED_PR, "head": BASE}]
    job, _ = _work_job(env, env["reviewer"], context)
    monkeypatch.setattr(runtime.repository, "read_repository", Mock(return_value={"ref": BLOB}))
    _run(job)
    decide.assert_not_called()
    assert job.status == "cancelled"
