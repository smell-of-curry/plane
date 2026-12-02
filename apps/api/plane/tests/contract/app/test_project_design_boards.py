# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only

from unittest.mock import patch

import pytest
from rest_framework.test import APIClient

from plane.db.models import DesignBoard, FileAsset, Project, ProjectMember, User, WorkspaceMember

pytestmark = [pytest.mark.contract, pytest.mark.django_db]


@pytest.fixture
def project(workspace, create_user):
    project = Project.objects.create(workspace=workspace, name="Design", identifier="DSN")
    ProjectMember.objects.create(project=project, member=create_user, role=20)
    return project


@pytest.fixture
def boards(workspace, project):
    return f"/api/workspaces/{workspace.slug}/projects/{project.id}/boards/"


@pytest.fixture
def board(session_client, boards):
    created = session_client.post(boards, {"name": "Concepts"}, format="json")
    assert created.status_code == 201, created.data
    return f"{boards}{created.data['id']}/"


def member_client(workspace, project, role=15):
    member = User.objects.create(email="designer@example.invalid", username="designer")
    WorkspaceMember.objects.create(workspace=workspace, member=member, role=role)
    ProjectMember.objects.create(project=project, member=member, role=role)
    client = APIClient()
    client.force_authenticate(user=member)
    return client


def test_board_cards_and_concurrent_edits(session_client, boards, board, project, workspace):
    member = member_client(workspace, project)
    second = member.post(boards, {"name": "Other designs"}, format="json")
    assert second.status_code == 201
    assert len(member.get(boards).data) == 2
    assert session_client.patch(board, {"name": "Welcome flow"}, format="json").data["name"] == "Welcome flow"
    items = board + "items/"
    note = member.post(items, {"kind": "note", "text": "Start here", "x": -72, "y": 30}, format="json")
    assert note.status_code == 201, note.data
    stroke = member.post(items, {"kind": "drawing", "points": [[0, 0], [40, 20]]}, format="json")
    assert stroke.status_code == 201
    link = member.post(items, {"kind": "board", "target_board_id": second.data["id"]}, format="json")
    assert link.status_code == 201
    note_url = items + str(note.data["id"]) + "/"
    assert session_client.patch(note_url, {"x": 750}, format="json").status_code == 200
    stale = member.patch(note_url, {"text": "Old draft", "expected_updated_at": note.data["updated_at"]}, format="json")
    assert stale.status_code == 409
    assert member.patch(note_url, {"text": "Revised idea"}, format="json").data["x"] == 750
    assert member.delete(items + str(stroke.data["id"]) + "/").status_code == 204
    saved = {item["kind"]: item for item in member.get(board).data["items"]}
    assert set(saved) == {"note", "board"}
    assert saved["note"]["text"] == "Revised idea"
    assert saved["board"]["target_board_id"] == second.data["id"]


def test_comment_authorship_and_guest_roles(session_client, workspace, project, board, create_user):
    items = board + "items/"
    comment = session_client.post(items, {"kind": "comment", "text": "Try navy."}, format="json")
    assert comment.status_code == 201, comment.data
    assert str(comment.data["created_by"]) == str(create_user.id)
    assert comment.data["author_name"] == create_user.display_name
    detail = items + str(comment.data["id"]) + "/"
    member = member_client(workspace, project)
    assert member.patch(detail, {"text": "Changed by someone else"}, format="json").status_code == 403
    assert member.delete(detail).status_code == 403
    assert member.patch(detail, {"x": 11}, format="json").status_code == 200
    ProjectMember.objects.filter(project=project, role=15).update(role=5)
    assert member.get(board).status_code == 403
    project.guest_view_all_features = True
    project.save()
    assert member.get(board).status_code == 200
    assert member.post(items, {"kind": "note"}, format="json").status_code == 403
    WorkspaceMember.objects.filter(workspace=workspace, role=15).update(is_active=False)
    assert member.get(board).status_code == 403


def test_board_links_project_scope_and_validation(session_client, workspace, project, board):
    other_project = Project.objects.create(workspace=workspace, name="Private", identifier="PRV")
    target = DesignBoard.objects.create(project=other_project, name="Unrelated")
    assert (
        session_client.get(f"/api/workspaces/{workspace.slug}/projects/{other_project.id}/boards/").status_code == 403
    )
    assert (
        session_client.post(
            board + "items/", {"kind": "board", "target_board_id": str(target.id)}, format="json"
        ).status_code
        == 400
    )
    wrong_project = board.rsplit("/boards/", 1)[0] + "/boards/" + str(target.id) + "/"
    assert session_client.get(wrong_project).status_code == 404
    for item in [
        {"kind": "comment", "text": " "},
        {"kind": "drawing", "points": [[0, "NaN"], [0, 0]]},
        {"kind": "note", "width": 0},
    ]:
        assert session_client.post(board + "items/", item, format="json").status_code == 400


def test_board_image_lifecycle(session_client, workspace, project, board, boards):
    board_id = board.rstrip("/").split("/")[-1]
    asset_base = f"/api/assets/v2/workspaces/{workspace.slug}/projects/{project.id}/"
    payload = {
        "entity_type": "BOARD_IMAGE",
        "entity_identifier": board_id,
        "name": "wireframe.png",
        "type": "image/png",
        "size": 150,
    }
    with (
        patch("plane.app.views.asset.v2.S3Storage") as storage,
        patch("plane.app.views.asset.v2.get_asset_object_metadata.delay"),
    ):
        storage.return_value.generate_presigned_post.return_value = {
            "url": "https://uploads.example.invalid/",
            "fields": {},
        }
        upload = session_client.post(asset_base, payload, format="json")
        assert upload.status_code == 200, upload.data
        asset_id = upload.data["asset_id"]
        item = {"kind": "image", "asset_id": asset_id}
        assert session_client.post(board + "items/", item, format="json").status_code == 400
        assert session_client.patch(asset_base + asset_id + "/", {}, format="json").status_code == 204
        created = session_client.post(board + "items/", item, format="json")
        assert created.status_code == 201
        assert created.data["asset_url"] == asset_base + asset_id + "/"
        assert session_client.get(board).data["items"][0]["asset_url"] == created.data["asset_url"]
        second = session_client.post(boards, {"name": "Other board"}, format="json").data
        assert session_client.post(boards + second["id"] + "/items/", item, format="json").status_code == 400
        storage.return_value.generate_presigned_url.return_value = "https://uploads.example.invalid/image"
        image = session_client.get(created.data["asset_url"])
        assert image.status_code == 302 and "no-store" in image["Cache-Control"]
        assert storage.return_value.generate_presigned_url.call_args.kwargs["disposition"] == "inline"
        guest = member_client(workspace, project, role=5)
        assert guest.get(created.data["asset_url"]).status_code == 403
        assert guest.post(asset_base, payload, format="json").status_code == 403
        outsider = Project.objects.create(workspace=workspace, name="Unrelated", identifier="EXT")
        elsewhere = DesignBoard.objects.create(project=outsider, name="Unrelated")
        assert (
            session_client.post(
                asset_base, {**payload, "entity_identifier": str(elsewhere.id)}, format="json"
            ).status_code
            == 400
        )
        assert FileAsset.objects.filter(entity_type=FileAsset.BOARD_IMAGE).count() == 1


def test_remove_board_hides_links_and_allows_no_new_image_reads(
    session_client, api_key_client, workspace, project, boards, board
):
    member = member_client(workspace, project)
    named = member.post(boards, {"name": "Child"}, format="json").data
    board_id = named["id"]
    target = boards + board_id + "/"
    assert member.delete(board).status_code == 403
    assert member.post(board + "items/", {}, format="json").status_code == 400
    card = member.post(board + "items/", {"kind": "board", "target_board_id": board_id}, format="json")
    assert card.status_code == 201
    asset = FileAsset.objects.create(
        workspace=workspace,
        project=project,
        entity_type=FileAsset.BOARD_IMAGE,
        entity_identifier=board_id,
        asset=f"{workspace.id}/image.png",
        attributes={"name": "image.png", "type": "image/png"},
        is_uploaded=True,
    )
    assert (
        member.post(target + "items/", {"kind": "image", "asset_id": str(asset.id)}, format="json").status_code == 201
    )
    assert member.delete(target).status_code == 204
    assert DesignBoard.all_objects.get(pk=board_id).deleted_at is not None
    assert FileAsset.objects.filter(pk=asset.pk).exists()
    assert all(summary["id"] != board_id for summary in member.get(boards).data)
    assert member.get(target).status_code == 404
    assert member.get(board).data["items"] == []
    base = f"/api/assets/v2/workspaces/{workspace.slug}/"
    for path in [
        str(asset.id) + "/",
        "download/" + str(asset.id) + "/",
        f"projects/{project.id}/{asset.id}/",
        f"projects/{project.id}/download/{asset.id}/",
    ]:
        assert session_client.get(base + path).status_code == 403
    assert api_key_client.get(f"/api/v1/workspaces/{workspace.slug}/assets/{asset.id}/").status_code == 403
    assert member.patch(target, {"name": "Resurrected"}, format="json").status_code == 404
    third = member.post(boards, {"name": "Archived concept"}, format="json").data
    assert session_client.delete(boards + third["id"] + "/").status_code == 204


@pytest.mark.django_db(transaction=True)
def test_two_writers_using_same_revision_do_not_overwrite(session_client, workspace, project, board, create_user):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier

    from django.db import connections

    member_client(workspace, project)
    collaborator = User.objects.get(username="designer")
    original = session_client.post(board + "items/", {"kind": "note", "text": "Draft"}, format="json").data
    card_url = board + "items/" + original["id"] + "/"
    ready = Barrier(2)

    def save(user, text):
        try:
            client = APIClient()
            client.force_authenticate(user=user)
            ready.wait(timeout=10)
            result = client.patch(
                card_url, {"text": text, "expected_updated_at": original["updated_at"]}, format="json"
            )
            return result.status_code, text
        finally:
            connections.close_all()

    with ThreadPoolExecutor(max_workers=2) as workers:
        futures = [workers.submit(save, create_user, "Left"), workers.submit(save, collaborator, "Right")]
        outcomes = {code: value for code, value in (future.result(timeout=15) for future in futures)}
    assert set(outcomes) == {200, 409}
    assert session_client.get(board).data["items"][0]["text"] == outcomes[200]
