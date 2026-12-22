# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""QA draft context includes strictly matched public project pages and no private bodies."""

from datetime import timedelta
from uuid import uuid4

import pytest
from django.utils import timezone

from plane.db.models import (
    Issue,
    Module,
    ModuleIssue,
    Page,
    PageLog,
    Project,
    ProjectPage,
    User,
    Workspace,
)
from plane.teamflow.models import Brief
from plane.teamqa.models import Build, Review
from plane.teamqa.prepare import GUIDANCE, PAGE_EXTRACT, PAGE_KEEP, _context, _pages

pytestmark = [pytest.mark.unit, pytest.mark.django_db]

SECRET_BODY = "Spawn inventory uses password hunter2 and https://files.example/x?token=hidden"
PUBLIC_BODY = "Restore inventory after join. Spawn kit testers keep the starter kit on a fresh pack."
HTML_BODY = "<p>Restore inventory after join. Spawn kit stays intact.</p><script>alert(1)</script>"


def _user():
    token = uuid4().hex[:10]
    return User.objects.create(email=f"{token}@pages.test", username=token, display_name="Owner")


def _workspace(owner, slug):
    return Workspace.objects.create(name=slug, owner=owner, slug=slug)


def _project(workspace, identifier):
    return Project.objects.create(workspace=workspace, name=identifier, identifier=identifier)


def _page(workspace, project, owner, name, body, **fields):
    page = Page.objects.create(
        workspace=workspace,
        owned_by=owner,
        name=name,
        description_html=f"<p>{body}</p>",
        **fields,
    )
    if project is not None:
        ProjectPage.objects.create(workspace=workspace, project=project, page=page)
    return page


@pytest.fixture
def env():
    owner = _user()
    workspace = _workspace(owner, f"ws-{uuid4().hex[:8]}")
    project = _project(workspace, "PAGE")
    module = Module.objects.create(project=project, name="Spawn kit", status="in-progress")
    issue = Issue.objects.create(project=project, name="Restore inventory")
    ModuleIssue.objects.create(project=project, issue=issue, module=module)
    review = Review.objects.create(
        issue=issue, workspace=workspace, project=project, checked_at=timezone.now()
    )
    build = Build.objects.create(
        review=review,
        fingerprint="a" * 64,
        evidence={
            "prs": [
                {
                    "role": "beh",
                    "repo": "engine",
                    "number": 87,
                    "branch": "example",
                    "head": "b" * 40,
                    "state": "open",
                    "ci": "pending",
                    "review": "awaiting review",
                    "files": ["spawn.json"],
                    "author": "hidden",
                    "url": "https://git.example/team/engine/pulls/87",
                }
            ]
        },
    )
    Brief.objects.create(
        workspace_id=workspace.id,
        project_id=project.id,
        issue=issue,
        outcome="Restore inventory",
        acceptance="Starter kit is present",
    )
    return {
        "owner": owner,
        "workspace": workspace,
        "project": project,
        "module": module,
        "issue": issue,
        "review": review,
        "build": build,
    }


def test_public_matched_page_supplies_plain_extract_and_ids(env):
    page = _page(env["workspace"], env["project"], env["owner"], "Spawn kit notes", PUBLIC_BODY)
    _page(env["workspace"], env["project"], env["owner"], "Unrelated cooking", "Bake bread for ten minutes.")
    rows = _pages(env["issue"])
    assert [row["id"] for row in rows] == [str(page.id)]
    assert rows[0]["title"] == "Spawn kit notes"
    assert "starter kit" in rows[0]["extract"]
    assert "<" not in rows[0]["extract"]
    assert set(rows[0]) == {"id", "title", "extract"}


def test_private_archived_deleted_foreign_and_unmapped_pages_stay_out(env):
    owner, workspace, project = env["owner"], env["workspace"], env["project"]
    kept = _page(workspace, project, owner, "Spawn kit public", PUBLIC_BODY)
    _page(workspace, project, owner, "Spawn kit private", PUBLIC_BODY, access=Page.PRIVATE_ACCESS)
    archived = _page(workspace, project, owner, "Spawn kit archived", PUBLIC_BODY)
    archived.archived_at = timezone.now().date()
    archived.save(update_fields=["archived_at"])
    deleted = _page(workspace, project, owner, "Spawn kit deleted", PUBLIC_BODY)
    deleted.delete()
    folder = _page(workspace, project, owner, "Spawn kit folder", PUBLIC_BODY, node_type=Page.FOLDER_NODE)
    other = _project(workspace, "OTHR")
    _page(workspace, other, owner, "Spawn kit other project", PUBLIC_BODY)
    stranger = _user()
    foreign = _workspace(stranger, f"fx-{uuid4().hex[:8]}")
    foreign_project = _project(foreign, "FORN")
    _page(foreign, foreign_project, stranger, "Spawn kit foreign", PUBLIC_BODY)
    unmapped = Page.objects.create(
        workspace=workspace, owned_by=owner, name="Spawn kit unmapped", description_html=f"<p>{PUBLIC_BODY}</p>"
    )
    mapping = ProjectPage.objects.get(page=kept)
    stale = _page(workspace, project, owner, "Spawn kit stale map", PUBLIC_BODY)
    ProjectPage.objects.filter(page=stale).delete()
    rows = _pages(env["issue"])
    assert [row["id"] for row in rows] == [str(kept.id)]
    blob = str(rows)
    for banned in (
        "private",
        "archived",
        "deleted",
        "folder",
        "other project",
        "foreign",
        "unmapped",
        "stale map",
        str(folder.id),
        str(unmapped.id),
        str(mapping.id),
    ):
        assert banned not in blob


def test_strict_match_uses_module_issue_or_page_log_not_loose_tokens(env):
    owner, workspace, project = env["owner"], env["workspace"], env["project"]
    titled = _page(workspace, project, owner, "Restore inventory checklist", "Use a fresh pack.")
    body = _page(workspace, project, owner, "Play notes", PUBLIC_BODY)
    linked = _page(workspace, project, owner, "Linked spec", "Keep the starter kit.")
    PageLog.objects.create(
        page=linked,
        workspace=workspace,
        entity_name="issue",
        entity_type="issue",
        entity_identifier=env["issue"].id,
    )
    _page(workspace, project, owner, "Inventory tips", "Count every restore step.")
    rows = _pages(env["issue"])
    assert {row["title"] for row in rows} == {
        "Restore inventory checklist",
        "Play notes",
        "Linked spec",
    }
    assert rows[0]["id"] == str(linked.id)
    assert {str(titled.id), str(body.id)} <= {row["id"] for row in rows}


def test_review_stage_is_not_a_topic_and_game_currency_is_not_a_secret(env):
    issue = env["issue"]
    issue.name = "Review"
    issue.save(update_fields=["name"])
    owner, ws, project = env["owner"], env["workspace"], env["project"]
    _page(ws, project, owner, "Review process", "Coding and testing instructions.")
    _page(ws, project, owner, "Spawn-kit", "A token buys one turn. " + "Play. " * 120 + "Spend eight shards.")
    rows = _pages(issue)
    assert [row["title"] for row in rows] == ["Spawn-kit"]
    assert "Spend eight shards" in rows[0]["extract"]


def test_private_grandparent_hides_public_descendants(env):
    owner, ws, project = env["owner"], env["workspace"], env["project"]
    root = _page(ws, project, owner, "Private folder", "", access=Page.PRIVATE_ACCESS, node_type=Page.FOLDER_NODE)
    child = _page(ws, project, owner, "Folder", "", parent=root, node_type=Page.FOLDER_NODE)
    _page(ws, project, owner, "Spawn kit child", PUBLIC_BODY, parent=child)
    assert _pages(env["issue"]) == []


def test_secret_and_link_text_never_leave_in_extracts(env):
    _page(env["workspace"], env["project"], env["owner"], "Spawn kit secrets", SECRET_BODY)
    rows = _pages(env["issue"])
    assert rows[0]["title"] == "Spawn kit secrets"
    assert rows[0]["extract"] == ""
    assert "hunter2" not in str(rows)
    assert "hidden" not in str(rows)
    assert "https" not in str(rows)


def test_html_page_body_is_not_injected(env):
    page = Page.objects.create(
        workspace=env["workspace"],
        owned_by=env["owner"],
        name="Spawn kit html",
        description_html=HTML_BODY,
    )
    ProjectPage.objects.create(workspace=env["workspace"], project=env["project"], page=page)
    extract = _pages(env["issue"])[0]["extract"]
    assert "<" not in extract and ">" not in extract
    assert "<script>" not in extract
    assert "Restore inventory" in extract


def test_page_list_is_capped_and_ranked(env):
    owner, workspace, project = env["owner"], env["workspace"], env["project"]
    linked = _page(workspace, project, owner, "Linked module spec", "Keep the starter kit.")
    PageLog.objects.create(
        page=linked,
        workspace=workspace,
        entity_name="module",
        entity_type="module",
        entity_identifier=env["module"].id,
    )
    for index in range(PAGE_KEEP + 3):
        _page(workspace, project, owner, f"Spawn kit extra {index}", PUBLIC_BODY)
    rows = _pages(env["issue"])
    assert len(rows) == PAGE_KEEP
    assert rows[0]["id"] == str(linked.id)
    assert all(len(row["extract"]) <= PAGE_EXTRACT for row in rows)


def test_context_keeps_briefs_and_pr_evidence_and_adds_guidance(env):
    _page(env["workspace"], env["project"], env["owner"], "Spawn kit notes", PUBLIC_BODY)
    context = _context(env["review"], env["build"])
    assert context["guidance"] == GUIDANCE
    assert "Never infer signoff" in context["guidance"]
    assert "never accept a change as a passed test" in context["guidance"]
    assert "concrete unresolved decision" in context["guidance"]
    assert context["brief"][0]["outcome"] == "Restore inventory"
    assert context["changes"][0]["number"] == 87
    assert "author" not in context["changes"][0]
    assert "url" not in context["changes"][0]
    assert context["pages"][0]["title"] == "Spawn kit notes"
    assert "pages" in context and context["pages"]


def test_moved_or_private_parent_pages_are_excluded(env):
    owner, workspace, project = env["owner"], env["workspace"], env["project"]
    parent = _page(
        workspace, project, owner, "Private folder", "", access=Page.PRIVATE_ACCESS, node_type=Page.FOLDER_NODE
    )
    child = _page(workspace, project, owner, "Spawn kit child", PUBLIC_BODY, parent=parent)
    moved = _page(workspace, project, owner, "Spawn kit moved", PUBLIC_BODY)
    moved.moved_to_project = uuid4()
    moved.save(update_fields=["moved_to_project"])
    kept = _page(workspace, project, owner, "Spawn kit kept", PUBLIC_BODY)
    rows = _pages(env["issue"])
    assert [row["id"] for row in rows] == [str(kept.id)]
    assert str(child.id) not in str(rows)
    assert str(moved.id) not in str(rows)


def test_stale_review_clock_is_unused_by_page_lookup(env):
    env["review"].checked_at = timezone.now() - timedelta(minutes=30)
    env["review"].save(update_fields=["checked_at"])
    _page(env["workspace"], env["project"], env["owner"], "Spawn kit notes", PUBLIC_BODY)
    assert _pages(env["issue"])[0]["title"] == "Spawn kit notes"
