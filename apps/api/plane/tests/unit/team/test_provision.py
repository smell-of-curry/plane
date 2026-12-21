# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Regression coverage for idempotent team provisioning."""

import json
from io import StringIO
from uuid import uuid4

import pytest
from django.core.management import CommandError, call_command

from plane.db.models import (
    Project,
    ProjectMember,
    ProjectNetwork,
    User,
    WorkspaceMember,
    WorkspaceMemberInvite,
)
from plane.team.models import Agent, Audit, Participant, Profile, Room

pytestmark = [pytest.mark.unit, pytest.mark.django_db]

AVATAR = "/avatars/role-bot.png"


def _user(email, *, bot=False, verified=True, active=True):
    token = uuid4().hex[:10]
    user = User.objects.create(
        email=email,
        username=token,
        display_name=token,
        is_bot=bot,
        is_active=active,
        is_email_verified=verified,
    )
    user.set_password("local-test-password")
    user.save()
    return user


def _project(workspace, owner, identifier, *, network=ProjectNetwork.PUBLIC.value):
    project = Project.objects.create(
        name=identifier,
        identifier=identifier,
        workspace=workspace,
        created_by=owner,
        project_lead=owner,
        network=network,
    )
    ProjectMember.objects.create(project=project, member=owner, workspace=workspace, role=20)
    return project


def _write(tmp_path, payload):
    path = tmp_path / "team.json"
    path.write_text(json.dumps(payload), encoding="utf-8")
    return str(path)


def _config(owner, project, human, *, extra_agents=None, groups=None, people=None):
    agents = [
        {
            "email": "role-engineer@example.test",
            "name": "Engineer",
            "role": "engineer",
            "title": "Build",
            "skills": "",
            "focus": "",
            "team": "",
            "space": "company-main",
            "bot": "engineer-bot",
            "projects": [str(project.id)],
            "avatar": AVATAR,
            "permissions": ["chat"],
            "paused": True,
            "daily_limit": 30,
            "concurrency": 2,
        }
    ]
    if extra_agents:
        agents.extend(extra_agents)
    return {
        "owner": str(owner.id),
        "agents": agents,
        "people": people
        if people is not None
        else [{"user_id": str(human.id), "role": "Lead", "skills": "review", "team": "core", "focus": "ship"}],
        "groups": groups
        if groups is not None
        else [
            {
                "name": "QA",
                "purpose": "qa",
                "project_id": str(project.id),
                "members": [str(human.id), "agent:engineer"],
            }
        ],
    }


def _run(slug, config, apply=False):
    out = StringIO()
    kwargs = {"slug": slug, "config": config, "stdout": out}
    if apply:
        kwargs["apply"] = True
    call_command("provision_team", **kwargs)
    return out.getvalue()


@pytest.fixture
def env(workspace, create_user):
    create_user.is_email_verified = True
    create_user.save(update_fields=["is_email_verified"])
    project = _project(workspace, create_user, "TEAM")
    human = _user("human-member@example.test")
    WorkspaceMember.objects.create(workspace=workspace, member=human, role=15)
    ProjectMember.objects.create(project=project, member=human, workspace=workspace, role=15)
    Profile.objects.create(workspace=workspace, user=human, role="Existing", skills="kept", team="prior", focus="same")
    outsider = _user("outsider@example.test")
    WorkspaceMember.objects.create(workspace=workspace, member=outsider, role=15)
    return {
        "workspace": workspace,
        "owner": create_user,
        "project": project,
        "human": human,
        "outsider": outsider,
    }


def test_reviewed_members_require_exact_identity_and_current_project_role(env, tmp_path):
    owner, ws, project = env["owner"], env["workspace"], env["project"]
    human = _user("known@example.test", verified=False)
    other = _user("unconfirmed@example.test", verified=False)
    guest = _user("guest@example.test", verified=False)
    inactive = _user("former@example.test", verified=False)
    for user, role in ((human, 15), (other, 15), (guest, 5), (inactive, 15)):
        WorkspaceMember.objects.create(workspace=ws, member=user, role=role)
        ProjectMember.objects.create(workspace=ws, project=project, member=user, role=role, is_active=user != inactive)
    reviewed = [
        {"user_id": str(user.id), "reviewed_display_name": user.display_name}
        for user in (human, guest, env["outsider"], inactive)
    ]
    group = {
        "name": "Checks",
        "purpose": "qa",
        "project_id": str(project.id),
        "members": [str(owner.id), str(other.id), *reviewed],
    }
    config = _write(tmp_path, _config(owner, project, env["human"], groups=[group]))
    _run(ws.slug, config, apply=True)
    _run(ws.slug, config, apply=True)
    room = Room.objects.get(purpose="qa")
    assert set(room.participants.values_list("user_id", flat=True)) == {owner.id, human.id}
    assert Audit.objects.get(actor=owner, target=room.id, action="reviewed_member").detail == {
        "user_id": str(human.id),
        "project_id": str(project.id),
    }
    assert not ProjectMember.objects.filter(project=project, member=env["outsider"]).exists()
    human.refresh_from_db()
    assert not human.is_email_verified
    User.objects.filter(pk=human.id).update(display_name="renamed")
    with pytest.raises(CommandError, match="no longer matches"):
        _run(ws.slug, config, apply=True)


def test_dry_run_writes_nothing(env, tmp_path):
    config = _write(tmp_path, _config(env["owner"], env["project"], env["human"]))
    output = _run(env["workspace"].slug, config)
    assert "Dry-run" in output
    assert User.objects.filter(email="role-engineer@example.test").count() == 0
    assert Agent.objects.count() == 0
    assert Room.objects.count() == 0
    assert WorkspaceMemberInvite.objects.count() == 0


def test_apply_creates_bot_without_password_or_invites(env, tmp_path):
    config = _write(tmp_path, _config(env["owner"], env["project"], env["human"]))
    _run(env["workspace"].slug, config, apply=True)
    bot = User.objects.get(email="role-engineer@example.test")
    assert bot.is_bot is True
    assert bot.has_usable_password() is False
    assert bot.avatar == AVATAR
    assert WorkspaceMember.objects.get(workspace=env["workspace"], member=bot).role == 15
    assert ProjectMember.objects.get(project=env["project"], member=bot).role == 15
    agent = Agent.objects.get(profile__user=bot)
    assert agent.paused is True
    assert agent.permissions == ["chat"]
    assert agent.owner_id == env["owner"].id
    assert list(agent.projects.values_list("id", flat=True)) == [env["project"].id]
    assert WorkspaceMemberInvite.objects.count() == 0
    human = Profile.objects.get(workspace=env["workspace"], user=env["human"])
    assert human.role == "Existing"
    assert human.skills == "kept"
    assert human.team == "prior"
    assert human.focus == "same"
    assert not ProjectMember.objects.filter(project=env["project"], member=env["outsider"]).exists()


def test_apply_is_idempotent(env, tmp_path):
    config = _write(tmp_path, _config(env["owner"], env["project"], env["human"]))
    _run(env["workspace"].slug, config, apply=True)
    _run(env["workspace"].slug, config, apply=True)
    assert User.objects.filter(email="role-engineer@example.test").count() == 1
    assert Agent.objects.count() == 1
    assert Room.objects.filter(purpose="qa").count() == 1
    room = Room.objects.get(purpose="qa")
    assert Participant.objects.filter(room=room).count() == 2


def test_existing_bot_user_id_is_reused(env, tmp_path):
    existing = _user("role-engineer@example.test", bot=True)
    payload = _config(env["owner"], env["project"], env["human"])
    payload["agents"][0]["user_id"] = str(existing.id)
    _run(env["workspace"].slug, _write(tmp_path, payload), apply=True)
    assert User.objects.filter(email="role-engineer@example.test").count() == 1
    assert Agent.objects.get().profile.user_id == existing.id
    existing.refresh_from_db()
    assert existing.has_usable_password() is False


def test_owner_must_be_enabled_admin(env, tmp_path):
    env["owner"].is_active = False
    env["owner"].save(update_fields=["is_active"])
    config = _write(tmp_path, _config(env["owner"], env["project"], env["human"]))
    with pytest.raises(CommandError, match="Owner"):
        _run(env["workspace"].slug, config, apply=True)
    assert Agent.objects.count() == 0


def test_human_email_collision_is_rejected(env, tmp_path):
    payload = _config(env["owner"], env["project"], env["human"])
    payload["agents"][0]["email"] = env["human"].email
    with pytest.raises(CommandError, match="collision"):
        _run(env["workspace"].slug, _write(tmp_path, payload), apply=True)
    env["human"].refresh_from_db()
    assert env["human"].is_bot is False
    assert Agent.objects.count() == 0


def test_private_and_secret_projects_are_rejected(env, tmp_path, monkeypatch):
    hidden = _project(env["workspace"], env["owner"], "HIDE")
    monkeypatch.setenv("TEAM_PRIVATE_PROJECTS", str(hidden.id))
    payload = _config(env["owner"], env["project"], env["human"])
    payload["agents"][0]["projects"] = [str(hidden.id)]
    with pytest.raises(CommandError, match="Private"):
        _run(env["workspace"].slug, _write(tmp_path, payload), apply=True)
    secret = _project(env["workspace"], env["owner"], "SEC", network=ProjectNetwork.SECRET.value)
    payload["agents"][0]["projects"] = [str(secret.id)]
    with pytest.raises(CommandError, match="Private"):
        _run(env["workspace"].slug, _write(tmp_path, payload), apply=True)
    assert Agent.objects.count() == 0


def test_duplicate_and_personal_mappings_are_rejected(env, tmp_path):
    payload = _config(env["owner"], env["project"], env["human"])
    payload["agents"].append({**payload["agents"][0], "email": "other-role@example.test", "role": "qa"})
    with pytest.raises(CommandError, match="Duplicate bot mapping"):
        _run(env["workspace"].slug, _write(tmp_path, payload), apply=True)
    payload = _config(env["owner"], env["project"], env["human"])
    payload["agents"][0]["space"] = str(env["owner"].id)
    with pytest.raises(CommandError, match="Personal"):
        _run(env["workspace"].slug, _write(tmp_path, payload), apply=True)
    assert Agent.objects.count() == 0


def test_invalid_apply_is_all_or_nothing(env, tmp_path):
    payload = _config(env["owner"], env["project"], env["human"])
    payload["people"][0]["user_id"] = str(uuid4())
    with pytest.raises(CommandError):
        _run(env["workspace"].slug, _write(tmp_path, payload), apply=True)
    assert User.objects.filter(email="role-engineer@example.test").count() == 0
    assert Agent.objects.count() == 0
    assert Room.objects.count() == 0


def test_groups_skip_stale_and_unverified_humans(env, tmp_path):
    stale = _user("stale-member@example.test")
    WorkspaceMember.objects.create(workspace=env["workspace"], member=stale, role=15, is_active=False)
    unverified = _user("unverified-member@example.test", verified=False)
    WorkspaceMember.objects.create(workspace=env["workspace"], member=unverified, role=15)
    ProjectMember.objects.create(project=env["project"], member=unverified, workspace=env["workspace"], role=15)
    payload = _config(
        env["owner"],
        env["project"],
        env["human"],
        groups=[
            {
                "name": "QA",
                "purpose": "qa",
                "project_id": str(env["project"].id),
                "members": [str(env["human"].id), str(stale.id), str(unverified.id), "agent:engineer"],
            }
        ],
    )
    _run(env["workspace"].slug, _write(tmp_path, payload), apply=True)
    room = Room.objects.get(purpose="qa")
    members = set(Participant.objects.filter(room=room).values_list("user_id", flat=True))
    assert env["human"].id in members
    assert stale.id not in members
    assert unverified.id not in members
    assert not ProjectMember.objects.filter(project=env["project"], member=stale).exists()


def test_blank_human_fields_can_be_filled(env, tmp_path):
    Profile.objects.filter(workspace=env["workspace"], user=env["human"]).update(role="", skills="", team="", focus="")
    _run(env["workspace"].slug, _write(tmp_path, _config(env["owner"], env["project"], env["human"])), apply=True)
    human = Profile.objects.get(workspace=env["workspace"], user=env["human"])
    assert human.role == "Lead"
    assert human.skills == "review"


def test_remote_config_path_is_rejected(env):
    with pytest.raises(CommandError, match="local"):
        _run(env["workspace"].slug, "https://example.test/team.json")
