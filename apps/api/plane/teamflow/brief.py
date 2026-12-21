# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Human-edited briefs are versioned separately from untrusted agent output."""

import hashlib
import json

from rest_framework import serializers
from rest_framework.exceptions import APIException

from .models import Brief, BriefRevision

BRIEF_FIELDS = ("outcome", "requirements", "acceptance", "decisions", "questions", "sources")


class RevisionConflict(APIException):
    status_code = 409
    default_detail = "This brief changed. Compare the latest version before saving your edits."


def digest(data):
    canonical = json.dumps(data, sort_keys=True, default=str, separators=(",", ":"))
    return hashlib.sha256(canonical.encode()).hexdigest()


class BriefInput(serializers.Serializer):
    version = serializers.IntegerField(min_value=0)
    outcome = serializers.CharField(max_length=2000, allow_blank=True, required=False)
    requirements = serializers.CharField(max_length=8000, allow_blank=True, required=False)
    acceptance = serializers.CharField(max_length=4000, allow_blank=True, required=False)
    decisions = serializers.CharField(max_length=4000, allow_blank=True, required=False)
    questions = serializers.CharField(max_length=2000, allow_blank=True, required=False)
    sources = serializers.CharField(max_length=2000, allow_blank=True, required=False)


def brief_data(brief):
    return {
        "version": brief.version if brief else 0,
        **{field: getattr(brief, field) if brief else "" for field in BRIEF_FIELDS},
    }


def update_brief(issue, actor, data):
    """Caller holds the work item row lock, including during initial creation."""
    serializer = BriefInput(data=data)
    serializer.is_valid(raise_exception=True)
    values = serializer.validated_data
    brief = Brief.objects.filter(issue=issue).first() or Brief(
        issue=issue, project_id=issue.project_id, workspace_id=issue.workspace_id
    )
    if (brief.project_id, brief.workspace_id) != (issue.project_id, issue.workspace_id):
        raise RevisionConflict("This work item moved. Ask the original project owner to review its brief.")
    if values.pop("version") != brief.version:
        raise RevisionConflict()
    if all(getattr(brief, key) == value for key, value in values.items()):
        return brief
    for key, value in values.items():
        setattr(brief, key, value)
    brief.version += 1
    brief.updated_by = actor
    brief.save()
    BriefRevision.objects.create(brief=brief, version=brief.version, snapshot=brief_data(brief), actor=actor)
    return brief
