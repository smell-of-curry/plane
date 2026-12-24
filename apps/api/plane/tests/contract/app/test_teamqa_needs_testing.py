# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

import json

import pytest
from django.db import connection
from django.test.utils import CaptureQueriesContext
from django.utils import timezone
from rest_framework.test import APIClient

from plane.db.models import Issue, Module, ModuleIssue, State, User, WorkspaceMember
from plane.team.models import Participant, Room
from plane.teamqa.models import Build, Review
from plane.teamqa.service import enroll, refresh
from plane.tests.contract.app.test_teamqa import SPEC, add_check, member
from plane.tests.contract.app import test_teamqa

qa = test_teamqa.qa


pytestmark = [pytest.mark.contract, pytest.mark.django_db]


def _path(qa):
    return f"{qa.base}needs-testing/"


def _queue_build(qa, issue):
    enroll(issue, explicit=True)
    build = refresh(issue.pk)
    response = qa.client.post(
        f"{qa.base}{issue.pk}/",
        {"action": "add", "build_id": str(build.pk), "spec": SPEC},
        format="json",
    )
    assert response.status_code == 200, response.data
    return build


def test_needs_testing_lists_open_module_titles_for_testers_only(qa):
    add_check(qa)
    held = "Which route should we test?"
    Build.objects.update(questions=held)
    lead = qa.client.get(_path(qa))
    assert lead.status_code == 200
    assert lead.data == [
        {"id": qa.issue.pk, "project_id": qa.project.pk, "identifier": f"PRJ-{qa.issue.sequence_id}", "title": "Demo"}
    ]
    assert set(lead.data[0]) == {"id", "project_id", "identifier", "title"}
    assert held not in json.dumps(lead.data, default=str)
    tester, client = member(qa)
    assert client.get(_path(qa)).data == []
    room = Room.objects.create(workspace=qa.workspace, project=qa.project, purpose="qa", kind="group")
    Participant.objects.create(room=room, user=tester)
    assert client.get(_path(qa)).data == lead.data
    guest = User.objects.create(username="guest", email="guest@example.invalid")
    WorkspaceMember.objects.create(workspace=qa.workspace, member=guest, role=5)
    guest_client = APIClient()
    guest_client.force_authenticate(user=guest)
    assert guest_client.get(_path(qa)).status_code == 403


def test_needs_testing_hides_closed_foreign_and_duplicate_module_rows(qa):
    add_check(qa)
    extra = Module.objects.create(project=qa.project, name="Other", status="in-progress")
    ModuleIssue.objects.create(project=qa.project, issue=qa.issue, module=extra)
    rows = qa.client.get(_path(qa)).data
    assert len(rows) == 1
    assert rows[0]["title"] == f"PRJ-{qa.issue.sequence_id}"
    Review.objects.filter(pk=qa.issue.pk).update(paused=True)
    assert qa.client.get(_path(qa)).data == []
    Review.objects.filter(pk=qa.issue.pk).update(paused=False)
    Build.objects.filter(review_id=qa.issue.pk).update(approved_at=timezone.now())
    assert qa.client.get(_path(qa)).data == []
    Build.objects.filter(review_id=qa.issue.pk).update(approved_at=None, superseded_at=timezone.now())
    assert qa.client.get(_path(qa)).data == []
    Build.objects.filter(review_id=qa.issue.pk).update(superseded_at=None)
    done = State.objects.get(project=qa.project, group="completed")
    Issue.objects.filter(pk=qa.issue.pk).update(state=done)
    assert qa.client.get(_path(qa)).data == []
    Issue.objects.filter(pk=qa.issue.pk).update(state=qa.issue.state)
    outsider = User.objects.create(username="outsider", email="outsider@example.invalid")
    WorkspaceMember.objects.create(workspace=qa.workspace, member=outsider, role=15)
    stranger = APIClient()
    stranger.force_authenticate(user=outsider)
    visible = qa.client.get(_path(qa)).data
    assert visible and visible[0]["id"] == qa.issue.pk
    assert stranger.get(_path(qa)).data == []
    assert "Secret" not in json.dumps(visible, default=str)


def test_needs_testing_query_count_stays_flat_as_reviews_grow(qa):
    add_check(qa)
    with CaptureQueriesContext(connection) as first:
        one = qa.client.get(_path(qa)).data
    other = Issue.objects.create(project=qa.project, name="Review two", state=qa.issue.state)
    ModuleIssue.objects.create(project=qa.project, issue=other, module=qa.module)
    _queue_build(qa, other)
    third = Issue.objects.create(project=qa.project, name="Review three", state=qa.issue.state)
    ModuleIssue.objects.create(project=qa.project, issue=third, module=qa.module)
    _queue_build(qa, third)
    with CaptureQueriesContext(connection) as grown:
        many = qa.client.get(_path(qa)).data
    assert len(one) == 1 and len(many) == 3
    assert {row["title"] for row in many} == {f"Demo · PRJ-{issue.sequence_id}" for issue in (qa.issue, other, third)}
    assert len(grown.captured_queries) <= len(first.captured_queries)
