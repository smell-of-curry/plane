# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

import pytest

from plane.db.models import DesignBoard, Project, ProjectMember

pytestmark = [pytest.mark.contract, pytest.mark.django_db]


@pytest.fixture
def project(workspace, create_user):
    project = Project.objects.create(workspace=workspace, name="Design", identifier="DSN", icon_prop={"name": "kept"})
    ProjectMember.objects.create(project=project, member=create_user, role=20)
    return project


def test_board_flag_saves_and_blocks_direct_access(session_client, workspace, project):
    projects = f"/api/workspaces/{workspace.slug}/projects/"
    boards = f"{projects}{project.id}/boards/"
    board = DesignBoard.objects.create(project=project, name="Concepts")
    detail = f"{boards}{board.id}/"

    # Existing projects have no flag, so Board stays on.
    assert session_client.get(f"{projects}{project.id}/").data["board_view"] is True
    assert session_client.get(detail).status_code == 200

    saved = session_client.patch(f"{projects}{project.id}/", {"board_view": False}, format="json")
    assert saved.status_code == 200, saved.data
    assert saved.data["board_view"] is False
    project.refresh_from_db()
    assert project.icon_prop == {"name": "kept", "board_view": False}
    for url in [projects, f"{projects}details/"]:
        assert session_client.get(url).data[0]["board_view"] is False

    icon_edit = session_client.patch(f"{projects}{project.id}/", {"icon_prop": {"name": "new"}}, format="json")
    assert icon_edit.status_code == 200 and icon_edit.data["board_view"] is False
    assert session_client.get(boards).status_code == 403
    assert session_client.get(detail).status_code == 403
    assert session_client.post(boards, {"name": "New"}, format="json").status_code == 403
    assert session_client.post(detail + "items/", {"kind": "note"}, format="json").status_code == 403

    # Disabling hides boards without deleting them.
    assert session_client.patch(f"{projects}{project.id}/", {"board_view": True}, format="json").status_code == 200
    assert session_client.get(detail).status_code == 200
