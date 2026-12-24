# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Team chat HTTP contract: session auth, roles, rooms, read state, files, shares."""

import json
from io import BytesIO
from unittest.mock import MagicMock
from urllib.parse import urlparse
from uuid import uuid4

import pytest
from django.core.files.uploadedfile import SimpleUploadedFile
from django.test import Client

from plane.db.models import Issue, Project, ProjectMember, State, User, Workspace, WorkspaceMember
from plane.settings.storage import S3Storage
from plane.team.models import Alert, Audit, File, Message, Participant, Request, Room

pytestmark = [pytest.mark.unit, pytest.mark.django_db]

SECRET = "private-excerpt-must-not-leak-9f3a"
FILE_BODY = b"team-attachment-bytes"


def _user(email, name):
    user = User.objects.create(email=email, username=email.split("@")[0], display_name=name, first_name=name)
    user.set_password("password")
    user.save()
    return user


def _login(user):
    client = Client()
    client.force_login(user)
    return client


def _base(slug):
    return f"/api/workspaces/{slug}/team/"


def _json(response):
    return json.loads(response.content.decode())


def _post(client, url, payload):
    return client.post(url, data=json.dumps(payload), content_type="application/json")


def _ok(response, *codes):
    allowed = codes or (200, 201)
    assert response.status_code in allowed, response.content
    return _json(response) if response.content else {}


def _denied(response):
    assert response.status_code in (401, 403, 404), response.content
    if response.content and response.get("Content-Type", "").startswith("application/json"):
        body = _json(response)
        if "detail" in body:
            assert isinstance(body["detail"], str)


def _room_by_kind(index, kind, **match):
    for room in index["rooms"]:
        if room["kind"] != kind:
            continue
        if all(room.get(key) == value for key, value in match.items()):
            return room
    raise AssertionError(f"no {kind} room matching {match} in {index['rooms']}")


def _file_path(url):
    parsed = urlparse(url)
    path = parsed.path or url
    if parsed.query:
        path = f"{path}?{parsed.query}"
    return path


@pytest.fixture
def s3_client(monkeypatch):
    objects = {}
    client = MagicMock(name="s3_client")

    def _body(value):
        if value is None:
            return b""
        if hasattr(value, "read"):
            data = value.read()
            return data if isinstance(data, bytes) else bytes(data)
        return value if isinstance(value, bytes) else str(value).encode()

    def put_object(**kwargs):
        objects[kwargs["Key"]] = _body(kwargs.get("Body"))
        return {"ETag": "mock"}

    def upload_fileobj(Fileobj, Bucket, Key, ExtraArgs=None, **kwargs):
        objects[Key] = _body(Fileobj)

    def get_object(**kwargs):
        data = objects.get(kwargs["Key"], b"")
        stream = BytesIO(data)
        return {"Body": stream, "ContentLength": len(data), "ContentType": "text/plain"}

    client.put_object.side_effect = put_object
    client.upload_fileobj.side_effect = upload_fileobj
    client.get_object.side_effect = get_object
    client.generate_presigned_url.return_value = "https://s3.example/team-file"
    client._objects = objects

    real_init = S3Storage.__init__

    def init(self, request=None):
        try:
            real_init(self, request)
        except Exception:
            self.aws_storage_bucket_name = "test-bucket"
        self.s3_client = client
        if not getattr(self, "aws_storage_bucket_name", None):
            self.aws_storage_bucket_name = "test-bucket"

    monkeypatch.setattr(S3Storage, "__init__", init)
    return client


@pytest.fixture
def chat(workspace, create_user, mock_redis, s3_client):
    admin = create_user
    member = _user("member@plane.so", "Member")
    peer = _user("peer@plane.so", "Peer")
    outsider_member = _user("hidden@plane.so", "Hidden")
    guest = _user("guest@plane.so", "Guest")
    stranger = _user("stranger@plane.so", "Stranger")
    WorkspaceMember.objects.create(workspace=workspace, member=member, role=15)
    WorkspaceMember.objects.create(workspace=workspace, member=peer, role=15)
    WorkspaceMember.objects.create(workspace=workspace, member=outsider_member, role=15)
    WorkspaceMember.objects.create(workspace=workspace, member=guest, role=5)
    project = Project.objects.create(name="Chat", identifier="CHAT", workspace=workspace, created_by=admin)
    hidden = Project.objects.create(name="Hidden", identifier="HID", workspace=workspace, created_by=admin)
    State.objects.create(
        name="Todo", project=project, workspace=workspace, group="unstarted", default=True, color="#000"
    )
    State.objects.create(
        name="Todo", project=hidden, workspace=workspace, group="unstarted", default=True, color="#000"
    )
    for user, role in ((admin, 20), (member, 15), (peer, 15)):
        ProjectMember.objects.create(project=project, member=user, workspace=workspace, role=role)
    ProjectMember.objects.create(project=hidden, member=admin, workspace=workspace, role=20)
    other = Workspace.objects.create(name="Other", owner=stranger, slug="other-workspace")
    WorkspaceMember.objects.create(workspace=other, member=stranger, role=20)
    issue = Issue.objects.create(name="Board item", project=project, workspace=workspace)
    return {
        "workspace": workspace,
        "slug": workspace.slug,
        "base": _base(workspace.slug),
        "admin": admin,
        "member": member,
        "peer": peer,
        "hidden_member": outsider_member,
        "guest": guest,
        "stranger": stranger,
        "other": other,
        "project": project,
        "hidden_project": hidden,
        "issue": issue,
        "admin_c": _login(admin),
        "member_c": _login(member),
        "peer_c": _login(peer),
        "hidden_c": _login(outsider_member),
        "guest_c": _login(guest),
        "stranger_c": _login(stranger),
        "s3": s3_client,
    }


def _direct(chat, author="admin_c", other="member"):
    payload = {"kind": "direct", "members": [str(chat[other].id)]}
    return _ok(_post(chat[author], f"{chat['base']}rooms/", payload))


def _group(chat):
    payload = {
        "kind": "group",
        "name": "Launch",
        "members": [str(chat["member"].id), str(chat["peer"].id)],
    }
    return _ok(_post(chat["admin_c"], f"{chat['base']}rooms/", payload))


def _project_room(chat):
    payload = {"kind": "project", "project_id": str(chat["project"].id)}
    return _ok(_post(chat["admin_c"], f"{chat['base']}rooms/", payload))


def _send(client, base, room_id, text, **extra):
    payload = {"text": text, "client_id": str(uuid4()), **extra}
    return _ok(_post(client, f"{base}rooms/{room_id}/messages/", payload))


def test_configured_qa_group_requires_current_admin_owner_and_project_members(chat):
    group = _group(chat)
    Room.objects.filter(pk=group["id"]).update(purpose="qa", project=chat["project"])
    url = f"{chat['base']}rooms/{group['id']}/"
    roster = {"members": [str(chat["member"].id)]}
    _denied(_post(chat["peer_c"], url, roster))
    for outsider in ("hidden_member", "guest"):
        _denied(_post(chat["admin_c"], url, {"members": [str(chat[outsider].id)]}))
    room = _ok(_post(chat["admin_c"], url, roster))
    assert room["can_manage"] is True
    assert set(room["members"]) == {str(chat["member"].id), str(chat["admin"].id)}
    _denied(chat["peer_c"].get(url + "messages/"))
    WorkspaceMember.objects.filter(workspace=chat["workspace"], member=chat["admin"]).update(role=15)
    locked = _ok(_post(chat["admin_c"], url, {"pinned": True}))
    assert locked["can_manage"] is False
    _denied(_post(chat["admin_c"], url, {"members": [str(chat["peer"].id)]}))


def test_personal_sidebar_is_private_and_survives_notification_changes(chat):
    base = chat["base"]
    sidebar = f"{base}sidebar/"
    viewer = chat["admin_c"]
    member = str(chat["member"].pk)
    peer = str(chat["peer"].pk)
    group = _group(chat)["id"]
    sections = ["people", "favorites", "navigation", "groups", "projects"]
    _ok(_post(viewer, f"{base}preferences/", {"digest": True, "quiet_start": "21:00"}))
    _ok(_post(viewer, sidebar, {"people": [peer, member], "groups": [group]}))
    saved = _ok(_post(viewer, sidebar, {"sections": sections, "pin": {"person": member, "pinned": True}}))
    assert saved == {"sections": sections, "people": [peer, member], "groups": [group], "pins": [member], "hidden": []}
    assert not Room.objects.filter(kind="direct").exists()
    _ok(_post(viewer, f"{base}preferences/", {"push": False}))
    index = _ok(viewer.get(f"{base}index/"))
    assert index["preferences"]["quiet_start"] == "21:00" and index["preferences"]["digest"]
    assert index["sidebar"] == saved
    other = _ok(chat["member_c"].get(f"{base}index/"))["sidebar"]
    assert other["people"] == other["groups"] == other["pins"] == [] and other["sections"] != sections
    dm = _direct(chat, "member_c", "admin")
    assert dm["pinned"] is False
    assert _room_by_kind(_ok(viewer.get(f"{base}index/")), "direct")["pinned"] is True
    assert not _ok(_post(viewer, f"{base}rooms/{dm['id']}/", {"pinned": False}))["pinned"]
    assert not _ok(viewer.get(f"{base}index/"))["sidebar"]["pins"]
    WorkspaceMember.objects.filter(member=chat["member"], workspace=chat["workspace"]).update(is_active=False)
    assert _ok(viewer.get(f"{base}index/"))["sidebar"]["people"] == [peer]


def test_pinning_a_hidden_group_restores_only_my_sidebar(chat):
    base, viewer = chat["base"], chat["admin_c"]
    group = _group(chat)["id"]
    for client in (viewer, chat["member_c"]):
        _ok(_post(client, base + "sidebar/", {"hide": {"room": group, "hidden": True}}))
    assert _ok(_post(viewer, f"{base}rooms/{group}/", {"pinned": True}))["pinned"]
    mine = _ok(viewer.get(base + "index/"))
    assert mine["sidebar"]["hidden"] == []
    assert _room_by_kind(mine, "group")["pinned"]
    other = _ok(chat["member_c"].get(base + "index/"))
    assert other["sidebar"]["hidden"] == [group]
    assert not _room_by_kind(other, "group")["pinned"]


def test_sidebar_hide_preserves_messages_and_membership(chat):
    base, viewer = chat["base"], chat["admin_c"]
    path = f"{base}sidebar/"
    group = _group(chat)["id"]
    _ok(_post(viewer, path, {"groups": [group]}))
    for hidden in (True, True, False, False):
        changed = _ok(_post(viewer, path, {"hide": {"room": group, "hidden": hidden}}))
        assert changed["hidden"] == ([group] if hidden else [])
        assert changed["groups"] == [group]
        assert _ok(viewer.get(base + "index/"))["sidebar"] == changed
        assert _ok(chat["member_c"].get(base + "index/"))["sidebar"]["hidden"] == []
        if hidden:
            sent = _send(chat["peer_c"], base, group, "Group message")
            row = _room_by_kind(_ok(viewer.get(base + "index/")), "group")
            assert row["last_message_id"] == sent["id"]
            assert row["unread"] > 0 and not row["muted"]
    _ok(_post(chat["member_c"], path, {"hide": {"room": group, "hidden": True}}))
    _ok(_post(viewer, f"{base}rooms/{group}/", {"members": [str(chat["peer"].id)]}))
    assert _ok(chat["member_c"].get(base + "index/"))["sidebar"]["hidden"] == []
    direct = _direct(chat)["id"]
    assert _post(viewer, path, {"hide": {"room": direct, "hidden": True}}).status_code == 400
    assert _post(viewer, path, {"hide": {"room": group, "hidden": 1}}).status_code == 400


def test_sidebar_rejects_hidden_people_rooms_and_invalid_order(chat):
    path = f"{chat['base']}sidebar/"
    other = str(chat["stranger"].id)
    peer = str(chat["peer"].id)
    private = _direct(chat)["id"]
    secret_group = _group(chat)["id"]
    for invalid in (
        {"people": [peer, peer]},
        {"people": [other]},
        {"people": [peer] * 501},
        {"people": [{}]},
        {"sections": ["navigation", "people", "groups", "projects", "projects"]},
        {"pin": {"person": other, "pinned": True}},
        {"pin": {"person": peer, "pinned": "true"}},
        {"groups": [private]},
        {"groups": [secret_group]},
        {"hide": {"room": private, "hidden": True}},
        {"hide": {"room": secret_group, "hidden": True}},
        {"hide": {"room": [], "hidden": False}},
        {"hide": {"room": private, "hidden": "false"}},
        {"push": True},
        {"pins": [peer]},
        [],
    ):
        assert _post(chat["hidden_c"], path, invalid).status_code == 400
    _denied(_post(chat["guest_c"], path, {"people": []}))
    _denied(_post(chat["stranger_c"], path, {"groups": []}))


def test_unauthenticated_index_rejected(chat):
    response = Client().get(f"{chat['base']}index/")
    _denied(response)
    assert response.status_code == 401


def test_guest_forbidden_on_team_chat(chat):
    for path in ("index/", "feed/"):
        response = chat["guest_c"].get(f"{chat['base']}{path}")
        assert response.status_code == 403
        assert _json(response)["detail"]
    response = _post(chat["guest_c"], f"{chat['base']}rooms/", {"kind": "direct", "members": [str(chat["admin"].id)]})
    assert response.status_code == 403
    assert _json(response)["detail"]


def test_foreign_origin_write_rejected(chat):
    response = chat["admin_c"].post(
        f"{chat['base']}rooms/",
        data=json.dumps({"kind": "direct", "members": [str(chat["member"].id)]}),
        content_type="application/json",
        HTTP_ORIGIN="https://evil.example.com",
    )
    assert response.status_code == 403
    assert Room.objects.filter(workspace=chat["workspace"], kind="direct").count() == 0


def test_index_lists_people_projects_and_hides_guests(chat):
    body = _ok(chat["admin_c"].get(f"{chat['base']}index/"))
    assert body["me"] == str(chat["admin"].id)
    assert body["admin"] is True
    ids = {person["id"] for person in body["people"]}
    assert str(chat["member"].id) in ids
    assert str(chat["guest"].id) not in ids
    project_ids = {item["id"] for item in body["projects"]}
    assert str(chat["project"].id) in project_ids
    member_index = _ok(chat["member_c"].get(f"{chat['base']}index/"))
    assert member_index["admin"] is False
    member_projects = {item["id"] for item in member_index["projects"]}
    assert str(chat["project"].id) in member_projects
    assert str(chat["hidden_project"].id) not in member_projects


def test_direct_group_and_project_messaging(chat):
    direct = _direct(chat)
    assert direct["kind"] == "direct"
    assert set(direct["members"]) == {str(chat["admin"].id), str(chat["member"].id)}
    sent = _send(chat["admin_c"], chat["base"], direct["id"], "hello direct")
    assert sent["text"] == "hello direct"
    assert sent["author_id"] == str(chat["admin"].id)
    assert sent["room_id"] == direct["id"]
    history = _ok(chat["member_c"].get(f"{chat['base']}rooms/{direct['id']}/messages/"))
    assert [item["text"] for item in history["messages"]] == ["hello direct"]
    assert history["more"] is False
    assert history["room"]["id"] == direct["id"]

    group = _group(chat)
    assert group["kind"] == "group"
    assert group["name"] == "Launch"
    assert group["can_manage"] is True
    _send(chat["member_c"], chat["base"], group["id"], "hello group")
    group_history = _ok(chat["peer_c"].get(f"{chat['base']}rooms/{group['id']}/messages/"))
    assert group_history["messages"][-1]["text"] == "hello group"
    assert group_history["room"]["can_manage"] is False

    project_room = _project_room(chat)
    assert project_room["kind"] == "project"
    assert project_room["project_id"] == str(chat["project"].id)
    _send(chat["peer_c"], chat["base"], project_room["id"], "hello project")
    project_history = _ok(chat["member_c"].get(f"{chat['base']}rooms/{project_room['id']}/messages/"))
    assert project_history["messages"][-1]["text"] == "hello project"
    _denied(chat["hidden_c"].get(f"{chat['base']}rooms/{project_room['id']}/messages/"))
    _denied(chat["hidden_c"].get(f"{chat['base']}rooms/{direct['id']}/messages/"))


def test_guest_cannot_be_direct_peer(chat):
    response = _post(
        chat["admin_c"],
        f"{chat['base']}rooms/",
        {"kind": "direct", "members": [str(chat["guest"].id)]},
    )
    assert response.status_code in (400, 403)
    assert _json(response)["detail"]


def test_unread_monotonic_read_and_alerts(chat):
    direct = _direct(chat)
    first = _send(chat["admin_c"], chat["base"], direct["id"], "one")
    second = _send(chat["admin_c"], chat["base"], direct["id"], "two")
    member_index = _ok(chat["member_c"].get(f"{chat['base']}index/"))
    room = _room_by_kind(member_index, "direct")
    assert room["unread"] >= 2
    author_index = _ok(chat["admin_c"].get(f"{chat['base']}index/"))
    assert _room_by_kind(author_index, "direct")["unread"] == 0
    alerts = Alert.objects.filter(workspace=chat["workspace"], recipient=chat["member"], message_id=second["id"])
    assert alerts.exists()

    marked = _ok(_post(chat["member_c"], f"{chat['base']}rooms/{direct['id']}/", {"read": second["id"]}))
    assert marked["unread"] == 0
    participant = Participant.objects.get(room_id=direct["id"], user=chat["member"])
    assert participant.read >= second["id"]

    stale = _ok(_post(chat["member_c"], f"{chat['base']}rooms/{direct['id']}/", {"read": first["id"]}))
    assert stale["unread"] == 0
    participant.refresh_from_db()
    assert participant.read >= second["id"]
    after = _ok(chat["member_c"].get(f"{chat['base']}index/"))
    assert _room_by_kind(after, "direct")["unread"] == 0


def test_mention_creates_alert_for_peer(chat):
    group = _group(chat)
    message = _send(
        chat["admin_c"],
        chat["base"],
        group["id"],
        "need you",
        mentions=[str(chat["peer"].id)],
    )
    assert str(chat["peer"].id) in message["mentions"]
    assert Alert.objects.filter(workspace=chat["workspace"], recipient=chat["peer"], message_id=message["id"]).exists()
    peer_index = _ok(chat["peer_c"].get(f"{chat['base']}index/"))
    room = next(item for item in peer_index["rooms"] if item["id"] == group["id"])
    assert room["unread"] >= 1


def test_access_revoked_and_other_workspace(chat):
    direct = _direct(chat)
    _send(chat["admin_c"], chat["base"], direct["id"], "still here")
    WorkspaceMember.objects.filter(workspace=chat["workspace"], member=chat["member"]).update(is_active=False)
    revoked = chat["member_c"].get(f"{chat['base']}index/")
    assert revoked.status_code == 403
    assert _json(revoked)["detail"]
    _denied(chat["member_c"].get(f"{chat['base']}rooms/{direct['id']}/messages/"))

    other_base = _base(chat["other"].slug)
    _denied(chat["admin_c"].get(f"{other_base}index/"))
    _denied(chat["stranger_c"].get(f"{chat['base']}index/"))
    _denied(chat["stranger_c"].get(f"{chat['base']}rooms/{direct['id']}/messages/"))
    foreign = _post(
        chat["stranger_c"],
        f"{chat['base']}rooms/{direct['id']}/messages/",
        {"text": "intrude", "client_id": str(uuid4())},
    )
    _denied(foreign)


def test_client_id_replay_returns_same_message(chat):
    direct = _direct(chat)
    client_id = str(uuid4())
    payload = {"text": "once", "client_id": client_id}
    first = _ok(_post(chat["admin_c"], f"{chat['base']}rooms/{direct['id']}/messages/", payload))
    second = _ok(_post(chat["admin_c"], f"{chat['base']}rooms/{direct['id']}/messages/", payload))
    assert first["id"] == second["id"]
    assert Message.objects.filter(room_id=direct["id"], client_id=client_id).count() == 1
    history = _ok(chat["member_c"].get(f"{chat['base']}rooms/{direct['id']}/messages/"))
    assert len([item for item in history["messages"] if item["text"] == "once"]) == 1


def test_attachments_require_session_and_use_s3(chat):
    direct = _direct(chat)
    upload = SimpleUploadedFile("notes.txt", FILE_BODY, content_type="text/plain")
    response = chat["admin_c"].post(
        f"{chat['base']}rooms/{direct['id']}/messages/",
        data={"text": "see file", "client_id": str(uuid4()), "files": upload},
    )
    message = _ok(response)
    assert message["files"]
    attached = message["files"][0]
    assert attached["name"] == "notes.txt"
    assert attached["type"] == "text/plain"
    assert attached["size"] == len(FILE_BODY)
    assert attached["url"]
    assert File.objects.filter(message_id=message["id"]).exists()
    assert chat["s3"].put_object.called or chat["s3"].upload_fileobj.called

    path = _file_path(attached["url"])
    downloaded = chat["member_c"].get(path)
    assert downloaded.status_code in (200, 302)
    if downloaded.status_code == 200:
        content = b"".join(downloaded.streaming_content) if downloaded.streaming else downloaded.content
        if content:
            assert FILE_BODY in content or content == FILE_BODY
    anonymous = Client().get(path)
    _denied(anonymous)
    _denied(chat["guest_c"].get(path))
    _denied(chat["hidden_c"].get(path))


def test_edit_and_delete_message(chat):
    direct = _direct(chat)
    message = _send(chat["admin_c"], chat["base"], direct["id"], "draft")
    edited = _ok(_post(chat["admin_c"], f"{chat['base']}messages/{message['id']}/", {"text": "revised"}))
    assert edited["text"] == "revised"
    assert edited["edited_at"]
    assert edited["deleted"] is False
    stored = Message.objects.get(pk=message["id"])
    assert stored.text == "revised"
    assert stored.edited_at is not None

    foreign = _post(chat["member_c"], f"{chat['base']}messages/{message['id']}/", {"text": "hijack"})
    assert foreign.status_code in (403, 404)
    stored.refresh_from_db()
    assert stored.text == "revised"

    deleted = _ok(_post(chat["admin_c"], f"{chat['base']}messages/{message['id']}/", {"delete": True}))
    assert deleted["deleted"] is True
    stored.refresh_from_db()
    assert stored.deleted is True
    history = _ok(chat["member_c"].get(f"{chat['base']}rooms/{direct['id']}/messages/"))
    found = next(item for item in history["messages"] if item["id"] == message["id"])
    assert found["deleted"] is True


def _delete(client, base, message_id):
    return _post(client, f"{base}messages/{message_id}/", {"delete": True})


def test_admin_deletes_another_authors_message_and_its_content(chat, monkeypatch):
    base, group = chat["base"], _group(chat)
    url = f"{base}rooms/{group['id']}/messages/"
    kept = _send(chat["peer_c"], base, group["id"], "earlier")
    upload = SimpleUploadedFile("notes.txt", FILE_BODY, content_type="text/plain")
    message = _ok(
        chat["member_c"].post(
            url,
            data={
                "text": SECRET,
                "client_id": str(uuid4()),
                "files": upload,
                "mentions": str(chat["peer"].id),
                "parent_id": kept["id"],
            },
        )
    )
    path = _file_path(message["files"][0]["url"])
    assert chat["peer_c"].get(path).status_code == 200
    assert _ok(chat["peer_c"].get(url))["removed"] == []

    refreshed = []
    monkeypatch.setattr("plane.team.messages.refresh", lambda ws, users: refreshed.append((ws, set(users))))
    deleted = _ok(_delete(chat["admin_c"], base, message["id"]))
    assert deleted["deleted"] is True and deleted["text"] == "" and deleted["files"] == []
    assert refreshed == [(chat["workspace"].id, {chat["admin"].id, chat["member"].id, chat["peer"].id})]

    page = _ok(chat["peer_c"].get(url))
    assert SECRET not in json.dumps(page)
    assert page["removed"] == [message["id"]]
    assert page["room"]["preview"] == "earlier"
    tombstone = next(row for row in page["messages"] if row["id"] == message["id"])
    assert tombstone["files"] == tombstone["mentions"] == []
    assert _ok(chat["peer_c"].get(url, {"q": SECRET}))["messages"] == []
    _denied(chat["peer_c"].get(path))
    _denied(chat["admin_c"].get(path))
    assert not Alert.objects.filter(message_id=message["id"], read_at=None).exists()
    audit = Audit.objects.get(workspace=chat["workspace"], action="message", target=str(message["id"]))
    assert audit.actor_id == chat["admin"].id
    assert audit.detail == {"fields": ["delete"], "author": str(chat["member"].id)}
    # The second click of a race finds nothing left to delete.
    assert _delete(chat["admin_c"], base, message["id"]).status_code == 404


def test_message_deletion_requires_author_or_admin_inside_the_room(chat):
    base, group = chat["base"], _group(chat)
    message = _send(chat["member_c"], base, group["id"], "keep me")
    assert _delete(chat["peer_c"], base, message["id"]).status_code == 403
    for client in ("hidden_c", "guest_c", "stranger_c"):
        _denied(_delete(chat[client], base, message["id"]))
    # An admin of another workspace cannot reach the message through either slug.
    assert _delete(chat["stranger_c"], _base(chat["other"].slug), message["id"]).status_code == 404
    # Moderation is deletion only. Nobody can rewrite someone else's words.
    assert _post(chat["admin_c"], f"{base}messages/{message['id']}/", {"text": "rewritten"}).status_code == 403

    # Workspace admins get no access to a direct conversation they are not part of.
    private = _direct(chat, "member_c", "peer")
    secret = _send(chat["member_c"], base, private["id"], SECRET)
    assert _delete(chat["admin_c"], base, secret["id"]).status_code == 404
    assert not Message.objects.filter(pk__in=[message["id"], secret["id"]], deleted=True).exists()

    WorkspaceMember.objects.filter(workspace=chat["workspace"], member=chat["admin"]).update(role=15)
    assert _delete(chat["admin_c"], base, message["id"]).status_code == 403
    _ok(_delete(chat["member_c"], base, message["id"]))


def test_direct_request_stays_waiting_after_read(chat):
    direct = _direct(chat)
    asked = _send(
        chat["admin_c"],
        chat["base"],
        direct["id"],
        "please review the build",
        request="review",
        recipient_id=str(chat["member"].id),
    )
    assert asked["request"] is not None
    assert asked["request"]["kind"] == "review"
    assert asked["request"]["recipient_id"] == str(chat["member"].id)
    assert Request.objects.filter(message_id=asked["id"], recipient=chat["member"], resolved_at__isnull=True).exists()

    waiting = _ok(chat["member_c"].get(f"{chat['base']}index/"))
    assert any(item["message_id"] == asked["id"] for item in waiting["requests"])
    _ok(_post(chat["member_c"], f"{chat['base']}rooms/{direct['id']}/", {"read": asked["id"]}))
    still = _ok(chat["member_c"].get(f"{chat['base']}index/"))
    assert _room_by_kind(still, "direct")["unread"] == 0
    assert any(item["message_id"] == asked["id"] for item in still["requests"])

    resolved = _ok(
        _post(
            chat["member_c"],
            f"{chat['base']}messages/{asked['id']}/",
            {"resolve": True, "answer": "looks good"},
        )
    )
    assert resolved["request"] is None or resolved["request"].get("id")
    request = Request.objects.get(message_id=asked["id"])
    assert request.resolved_at is not None
    assert request.answer == "looks good"
    cleared = _ok(chat["member_c"].get(f"{chat['base']}index/"))
    assert all(item["message_id"] != asked["id"] for item in cleared["requests"])


def test_private_excerpt_share_does_not_leak(chat):
    direct = _direct(chat)
    private = _send(chat["admin_c"], chat["base"], direct["id"], SECRET)
    project_room = _project_room(chat)
    created = _ok(
        _post(
            chat["admin_c"],
            f"{chat['base']}messages/{private['id']}/",
            {"title": "Public follow-up", "project_id": str(chat["project"].id), "summary": "Need a public recap"},
        )
    )
    assert created["item"] is not None
    issue = Issue.objects.get(pk=created["item"]["id"])
    blob = " ".join(
        [
            issue.name or "",
            issue.description_html or "",
            issue.description_stripped or "",
            json.dumps(issue.description_json or {}),
        ]
    )
    assert SECRET not in blob
    assert issue.project_id == chat["project"].id

    project_history = _ok(chat["member_c"].get(f"{chat['base']}rooms/{project_room['id']}/messages/"))
    assert all(SECRET not in (item["text"] or "") for item in project_history["messages"])
    feed = _ok(chat["member_c"].get(f"{chat['base']}feed/"))
    private_ids = {
        str(room.id) for room in Room.objects.filter(workspace=chat["workspace"], kind__in=["direct", "group"])
    }
    for post in feed["posts"]:
        assert SECRET not in (post["text"] or "")
        assert post["room_id"] not in private_ids
    member_direct = chat["member_c"].get(f"{chat['base']}rooms/{direct['id']}/messages/")
    assert SECRET in json.dumps(_ok(member_direct))
    _denied(chat["peer_c"].get(f"{chat['base']}rooms/{direct['id']}/messages/"))


def test_project_message_creates_work_item(chat):
    project_room = _project_room(chat)
    message = _send(chat["member_c"], chat["base"], project_room["id"], "Ship the HUD overlay")
    created = _ok(
        _post(
            chat["admin_c"],
            f"{chat['base']}messages/{message['id']}/",
            {
                "title": "HUD overlay",
                "project_id": str(chat["project"].id),
                "summary": "Implement the overlay from chat",
            },
        )
    )
    assert created["item"]["name"]
    assert created["item"]["project_id"] == str(chat["project"].id)
    assert created["item"]["identifier"].startswith("CHAT-")
    issue = Issue.objects.get(pk=created["item"]["id"])
    assert issue.name == "HUD overlay"
    assert issue.project_id == chat["project"].id
    stored = Message.objects.get(pk=message["id"])
    assert stored.item_id == issue.id
    history = _ok(chat["peer_c"].get(f"{chat['base']}rooms/{project_room['id']}/messages/"))
    linked = next(item for item in history["messages"] if item["id"] == message["id"])
    assert linked["item"]["id"] == str(issue.id)


def test_messages_page_oldest_first(chat):
    direct = _direct(chat)
    ids = []
    for index in range(51):
        ids.append(_send(chat["admin_c"], chat["base"], direct["id"], f"m{index}")["id"])
    page = _ok(chat["member_c"].get(f"{chat['base']}rooms/{direct['id']}/messages/"))
    assert len(page["messages"]) == 50
    assert page["more"] is True
    page_ids = [item["id"] for item in page["messages"]]
    assert page_ids == sorted(page_ids)
    assert page_ids[-1] == ids[-1]
    older = _ok(chat["member_c"].get(f"{chat['base']}rooms/{direct['id']}/messages/", {"before": page_ids[0]}))
    assert [item["id"] for item in older["messages"]] == [ids[0]]
    assert older["more"] is False


def test_issue_room_lazy_and_project_scoped(chat):
    room = _ok(
        _post(
            chat["admin_c"],
            f"{chat['base']}rooms/",
            {"kind": "issue", "project_id": str(chat["project"].id), "issue_id": str(chat["issue"].id)},
        )
    )
    assert room["kind"] == "issue"
    assert room["issue_id"] == str(chat["issue"].id)
    again = _ok(
        _post(
            chat["member_c"],
            f"{chat['base']}rooms/",
            {"kind": "issue", "project_id": str(chat["project"].id), "issue_id": str(chat["issue"].id)},
        )
    )
    assert again["id"] == room["id"]
    _send(chat["member_c"], chat["base"], room["id"], "on the item")
    _denied(chat["hidden_c"].get(f"{chat['base']}rooms/{room['id']}/messages/"))


def test_split_directory_matches_legacy_index_and_rechecks_access(chat, monkeypatch):
    url = chat["base"] + "index/"
    client = chat["member_c"]
    full = _ok(client.get(url))
    work = _ok(client.get(url + "?view=work"))
    assert work.keys() == {"me", "admin", "people"}
    assert work["me"] == full["me"] and work["admin"] == full["admin"]
    assert not work["admin"]
    assert all("avatar" not in row and "work" in row for row in work["people"])
    monkeypatch.setattr("plane.team.work.add_directory_work", lambda *_: pytest.fail("unexpected work load"))
    core = _ok(client.get(url + "?view=core"))
    assert all("work" not in row and "waiting" not in row for row in core["people"])
    base = {row["id"]: row for row in core["people"]}
    by_id = {row["id"]: row for row in work["people"]}
    assert [person | by_id[key] for key, person in base.items()] == full["people"]
    assert core["rooms"] == full["rooms"]
    WorkspaceMember.objects.filter(workspace=chat["workspace"], member=chat["member"]).update(is_active=False)
    for view in ("core", "work"):
        _denied(client.get(url + "?view=" + view))


def test_typing_is_a_private_hint_not_a_directory_or_message_refresh(chat, monkeypatch):
    group = _group(chat)
    path = chat["base"] + "rooms/" + group["id"] + "/"
    typing = path + "typing/"
    events = []
    monkeypatch.setattr("plane.team.rooms.refresh", lambda ws, ids, **kw: events.append((set(ids), kw)))
    monkeypatch.setattr("plane.team.rooms.one", lambda *_: pytest.fail("typing ack serialized the room"))
    assert _ok(_post(chat["member_c"], path + "?ack=1", {"typing": True})) == {"ok": True}
    assert events == [({chat["admin"].pk, chat["peer"].pk}, {"signal": "team:typing"})]
    assert _ok(chat["admin_c"].get(typing)) == {"typing": [str(chat["member"].pk)]}
    assert _ok(chat["member_c"].get(typing)) == {"typing": []}
    for client in ("hidden_c", "stranger_c", "guest_c"):
        _denied(chat[client].get(typing))
    Participant.objects.filter(room_id=group["id"], user=chat["admin"]).delete()
    _denied(chat["admin_c"].get(typing))
    WorkspaceMember.objects.filter(workspace=chat["workspace"], member=chat["member"]).update(is_active=False)
    assert _ok(chat["peer_c"].get(typing)) == {"typing": []}


def test_only_single_purpose_updates_are_narrow(chat, monkeypatch):
    direct = _direct(chat)
    path = chat["base"] + "rooms/" + direct["id"] + "/"
    msg = _send(chat["admin_c"], chat["base"], direct["id"], "New message")
    events = []
    monkeypatch.setattr("plane.team.rooms.refresh", lambda ws, ids, **kw: events.append((set(ids), kw)))
    read = _ok(_post(chat["member_c"], path, {"read": msg["id"]}))
    assert read["unread"] == 0 and events == [({chat["member"].pk}, {"signal": "team:read"})]
    legacy = _ok(_post(chat["member_c"], path, {"typing": True, "muted": True}))
    assert legacy["id"] == direct["id"] and legacy["muted"]
    assert events[-1][1] == {}


def test_private_message_invalidates_chat_but_work_requests_still_refresh_everything(chat, monkeypatch):
    direct = _direct(chat)
    events = []
    monkeypatch.setattr("plane.team.messages.refresh", lambda ws, ids, **kw: events.append((set(ids), kw)))
    monkeypatch.setattr("plane.team.delivery.refresh", lambda *_: pytest.fail("duplicate full refresh"))
    msg = _send(chat["admin_c"], chat["base"], direct["id"], "Hello")
    assert Alert.objects.filter(message_id=msg["id"], recipient=chat["member"]).exists()
    assert events[-1] == ({chat["admin"].pk, chat["member"].pk}, {"signal": "team:chat"})
    _send(
        chat["admin_c"], chat["base"], direct["id"], "Question", request="question", recipient_id=str(chat["member"].pk)
    )
    assert events[-1][1] == {}
    project = _project_room(chat)
    _send(chat["admin_c"], chat["base"], project["id"], "Public project update")
    assert events[-1][1] == {}
