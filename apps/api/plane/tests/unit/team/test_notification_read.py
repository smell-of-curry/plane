# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Bell mark-all-read: current user only, persist across reload, keep rows."""

import json
from uuid import uuid4

import pytest
from django.test import Client

from plane.db.models import Issue, Project, ProjectMember, State, User, Workspace, WorkspaceMember
from plane.team.models import Alert, Message, Participant, Request

pytestmark = [pytest.mark.unit, pytest.mark.django_db]


def _user(email, name):
    user = User.objects.create(email=email, username=email.split("@")[0], display_name=name, first_name=name)
    user.set_password("password")
    user.save()
    return user


def _login(user):
    client = Client()
    client.force_login(user)
    return client


def _json(response):
    return json.loads(response.content.decode())


def _post(client, url, payload):
    return client.post(url, data=json.dumps(payload), content_type="application/json")


def _ok(response, *codes):
    allowed = codes or (200, 201)
    assert response.status_code in allowed, response.content
    return _json(response) if response.content else {}


@pytest.fixture
def bell(workspace, create_user, mock_redis):
    admin = create_user
    member = _user("bell-member@plane.so", "Member")
    peer = _user("bell-peer@plane.so", "Peer")
    guest = _user("bell-guest@plane.so", "Guest")
    stranger = _user("bell-stranger@plane.so", "Stranger")
    WorkspaceMember.objects.create(workspace=workspace, member=member, role=15)
    WorkspaceMember.objects.create(workspace=workspace, member=peer, role=15)
    WorkspaceMember.objects.create(workspace=workspace, member=guest, role=5)
    project = Project.objects.create(name="Bell", identifier="BELL", workspace=workspace, created_by=admin)
    State.objects.create(
        name="Todo", project=project, workspace=workspace, group="unstarted", default=True, color="#000"
    )
    for user, role in ((admin, 20), (member, 15), (peer, 15)):
        ProjectMember.objects.create(project=project, member=user, workspace=workspace, role=role)
    issue = Issue.objects.create(name="Bell item", project=project, workspace=workspace, created_by=admin)
    other = Workspace.objects.create(name="Other bell", owner=stranger, slug="other-bell")
    WorkspaceMember.objects.create(workspace=other, member=stranger, role=20)
    other_project = Project.objects.create(name="Other", identifier="OTH", workspace=other, created_by=stranger)
    State.objects.create(
        name="Todo", project=other_project, workspace=other, group="unstarted", default=True, color="#000"
    )
    ProjectMember.objects.create(project=other_project, member=stranger, workspace=other, role=20)
    other_issue = Issue.objects.create(name="Other item", project=other_project, workspace=other, created_by=stranger)
    return {
        "workspace": workspace,
        "base": f"/api/workspaces/{workspace.slug}/team/",
        "admin": admin,
        "member": member,
        "peer": peer,
        "guest": guest,
        "stranger": stranger,
        "project": project,
        "issue": issue,
        "other": other,
        "other_project": other_project,
        "other_issue": other_issue,
        "admin_c": _login(admin),
        "member_c": _login(member),
        "peer_c": _login(peer),
        "guest_c": _login(guest),
        "stranger_c": _login(stranger),
    }


def _direct(bell):
    return _ok(_post(bell["admin_c"], f"{bell['base']}rooms/", {"kind": "direct", "members": [str(bell["member"].id)]}))


def _group(bell):
    return _ok(
        _post(
            bell["admin_c"],
            f"{bell['base']}rooms/",
            {"kind": "group", "name": "Bell group", "members": [str(bell["member"].id), str(bell["peer"].id)]},
        )
    )


def _send(client, base, room_id, text, **extra):
    return _ok(_post(client, f"{base}rooms/{room_id}/messages/", {"text": text, "client_id": str(uuid4()), **extra}))


def _room(index, room_id):
    return next(row for row in index["rooms"] if row["id"] == room_id)


def test_mark_all_read_clears_current_user_count_and_survives_reload(bell):
    base = bell["base"]
    direct = _direct(bell)
    group = _group(bell)
    first = _send(bell["admin_c"], base, direct["id"], "one")
    second = _send(bell["admin_c"], base, direct["id"], "two")
    group_msg = _send(bell["admin_c"], base, group["id"], "group ping")
    asked = _send(
        bell["admin_c"],
        base,
        group["id"],
        "Need a review?",
        request="review",
        recipient_id=str(bell["member"].id),
    )
    alert = Alert.objects.create(
        workspace=bell["workspace"],
        recipient=bell["member"],
        project=bell["project"],
        issue=bell["issue"],
        kind="assignment",
        text="You were assigned: BELL-1 Bell item",
        key=f"bell:{uuid4()}",
    )
    peer_alert = Alert.objects.create(
        workspace=bell["workspace"],
        recipient=bell["peer"],
        project=bell["project"],
        issue=bell["issue"],
        kind="mention",
        text="You were mentioned",
        key=f"bell-peer:{uuid4()}",
    )
    other_alert = Alert.objects.create(
        workspace=bell["other"],
        recipient=bell["stranger"],
        project=bell["other_project"],
        issue=bell["other_issue"],
        kind="assignment",
        text="Other workspace assignment",
        key=f"bell-other:{uuid4()}",
    )

    before = _ok(bell["member_c"].get(f"{base}index/"))
    assert _room(before, direct["id"])["unread"] >= 2
    assert any(row["id"] == str(alert.id) for row in before["alerts"])
    assert any(row["id"] == str(Request.objects.get(message_id=asked["id"]).id) for row in before["requests"])
    peer_before = _ok(bell["peer_c"].get(f"{base}index/"))
    assert _room(peer_before, group["id"])["unread"] >= 1

    _ok(_post(bell["member_c"], f"{base}notifications/read/", {}))

    after = _ok(bell["member_c"].get(f"{base}index/"))
    assert _room(after, direct["id"])["unread"] == 0
    assert _room(after, group["id"])["unread"] == 0
    assert after["alerts"] == []
    assert any(row["message_id"] == asked["id"] for row in after["requests"])

    reloaded = _ok(bell["member_c"].get(f"{base}index/"))
    assert _room(reloaded, direct["id"])["unread"] == 0
    assert reloaded["alerts"] == []
    assert any(row["message_id"] == asked["id"] and row["read"] for row in reloaded["requests"])

    assert (
        Message.objects.filter(pk__in=[first["id"], second["id"], group_msg["id"], asked["id"]], deleted=False).count()
        == 4
    )
    alert.refresh_from_db()
    assert alert.read_at is not None
    request_row = Request.objects.get(message_id=asked["id"])
    assert request_row.resolved_at is None
    assert Participant.objects.get(room_id=direct["id"], user=bell["member"]).read >= second["id"]

    peer_after = _ok(bell["peer_c"].get(f"{base}index/"))
    assert _room(peer_after, group["id"])["unread"] >= 1
    peer_alert.refresh_from_db()
    assert peer_alert.read_at is None
    other_alert.refresh_from_db()
    assert other_alert.read_at is None
    assert Participant.objects.get(room_id=direct["id"], user=bell["admin"]).read == 0


def test_mark_all_read_rejects_guest_and_foreign_workspace(bell):
    assert bell["guest_c"].post(
        f"{bell['base']}notifications/read/", data="{}", content_type="application/json"
    ).status_code in (
        401,
        403,
        404,
    )
    foreign = bell["stranger_c"].post(f"{bell['base']}notifications/read/", data="{}", content_type="application/json")
    assert foreign.status_code in (401, 403, 404)
