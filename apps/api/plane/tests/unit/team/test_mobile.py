# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

import hashlib
import json
from uuid import uuid4

import pytest
from plane.db.models import User, WorkspaceMember

pytestmark = [pytest.mark.unit, pytest.mark.django_db]


def test_manifest_is_workspace_scoped_and_invalid_links_are_dropped(tmp_path, monkeypatch):
    from plane.team import mobile

    monkeypatch.setattr(mobile, "ROOT", tmp_path)
    (tmp_path / "current.json").write_text(json.dumps({
        "workspace": "pokebedrock",
        "ios": {"version": "1.2.0", "build": 8, "invite_url": "https://evil.test/join/abcdef"},
        "android": None,
    }))
    result = mobile._manifest("pokebedrock")
    assert mobile._ios(result["ios"])["invite_url"] is None
    assert mobile._android(result["android"]) is None
    assert mobile._manifest("another-workspace") is None


def test_signed_apk_download_is_workspace_scoped_and_immutable(tmp_path, monkeypatch, workspace, create_user, session_client):
    from plane.team import mobile

    workspace.slug = "pokebedrock"
    workspace.save(update_fields=["slug"])
    monkeypatch.setattr(mobile, "ROOT", tmp_path)
    payload = b"signed-apk-fixture"
    digest = hashlib.sha256(payload).hexdigest()
    (tmp_path / "Plane-1.0.0-6.apk").write_bytes(payload)
    (tmp_path / "current.json").write_text(json.dumps({
        "workspace": "pokebedrock",
        "ios": {"version": "1.0.0", "build": 6, "invite_url": None},
        "android": {"version": "1.0.0", "build": 6, "size": len(payload), "sha256": digest, "notes": "Staff preview"},
    }))
    response = session_client.get(f"/api/workspaces/{workspace.slug}/team/mobile/android/")
    assert response.status_code == 200
    assert b"".join(response.streaming_content) == payload
    assert response["Cache-Control"] == "private, no-store"
    assert 'filename="Plane-1.0.0-6.apk"' in response["Content-Disposition"]
    response = session_client.get(f"/api/workspaces/{workspace.slug}/team/mobile/")
    assert response.status_code == 200
    assert response.json()["android"]["sha256"] == digest


def test_mobile_routes_require_active_human_non_guest_membership(workspace, session_client):
    from plane.db.models.project import ROLE

    guest = User.objects.create(username=uuid4().hex, email=f"{uuid4().hex}@example.test", display_name="Guest")
    WorkspaceMember.objects.create(workspace=workspace, member=guest, role=ROLE.GUEST.value)
    session_client.force_authenticate(user=guest)
    response = session_client.get(f"/api/workspaces/{workspace.slug}/team/mobile/")
    assert response.status_code == 403


def test_missing_or_unsafe_android_package_returns_not_found(tmp_path, monkeypatch, workspace, create_user, session_client):
    from plane.team import mobile

    workspace.slug = "pokebedrock"
    workspace.save(update_fields=["slug"])
    monkeypatch.setattr(mobile, "ROOT", tmp_path)
    (tmp_path / "current.json").write_text(json.dumps({
        "workspace": "pokebedrock",
        "android": {"version": "1.0.0", "build": 6, "size": 4, "sha256": "0" * 64, "notes": ""},
    }))
    response = session_client.get(f"/api/workspaces/{workspace.slug}/team/mobile/android/")
    assert response.status_code == 404

