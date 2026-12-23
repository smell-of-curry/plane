# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

from urllib.parse import urlparse

from rest_framework import serializers
from rest_framework.exceptions import ValidationError

from plane.db.models import FileAsset

from .connectors import clean


class Specification(serializers.Serializer):
    action = serializers.CharField(max_length=1200)
    setup = serializers.CharField(max_length=1000, allow_blank=True, default="")
    expected = serializers.CharField(max_length=1200)
    platform = serializers.ChoiceField(choices=("PC", "Mobile", "Xbox", "PlayStation", "Nintendo Switch", "Any"))
    players = serializers.IntegerField(min_value=1, max_value=8, default=1)
    pack = serializers.ChoiceField(choices=("fresh", "cached", "either"), default="either")
    save = serializers.ChoiceField(choices=("fresh", "isolated copy", "either"), default="either")
    target = serializers.ChoiceField(
        choices=("coding", "assets", "res-integration", "modeling", "planning", "investigation"), default="coding"
    )

    def validate(self, attrs):
        for key in ("action", "setup", "expected"):
            if clean(attrs[key], len(attrs[key])) != attrs[key] or any(c in attrs[key] for c in ("<", ">")):
                raise ValidationError("Use plain text for test steps. Keep links in the work item.")
        return attrs


class Checklist(serializers.Serializer):
    checks = Specification(many=True, max_length=30)
    change = serializers.CharField(max_length=2000, allow_blank=True, default="")
    risks = serializers.CharField(max_length=2000, allow_blank=True, default="")
    questions = serializers.CharField(max_length=1000, allow_blank=True, default="")

    def validate_questions(self, value):
        # A nonempty field holds invitations. Match only the entire negative
        # response and never modify existing builds or a lead's recorded answer.
        if value.casefold().removesuffix(".") in {"none", "no questions", "no open questions"}:
            return ""
        return value


class TestResult(serializers.Serializer):
    device = serializers.CharField(max_length=150, allow_blank=True, default="")
    device_model = serializers.CharField(max_length=150, allow_blank=True, default="")
    client_version = serializers.CharField(max_length=60, allow_blank=True, default="")
    actual = serializers.CharField(max_length=3000, allow_blank=True, default="")
    context = serializers.CharField(max_length=500, allow_blank=True, default="")
    evidence_id = serializers.UUIDField(allow_null=True, required=False)
    bug_id = serializers.UUIDField(allow_null=True, required=False)
    bug_identifier = serializers.CharField(allow_blank=True, max_length=80, required=False)
    target_id = serializers.UUIDField(allow_null=True, required=False)


class ReleaseInput(serializers.Serializer):
    version = serializers.RegexField(r"^[\w.-][\w .+-]{0,79}$")
    baseline = serializers.CharField(max_length=400)
    target = serializers.CharField(max_length=200)
    blog_url = serializers.URLField(max_length=400, allow_blank=True, default="")
    notes = serializers.CharField(max_length=4000, allow_blank=True, default="")
    change = serializers.CharField(max_length=2000)
    risks = serializers.CharField(max_length=2000, allow_blank=True, default="")
    screenshot_id = serializers.UUIDField(allow_null=True, required=False)
    version_at = serializers.DateTimeField(required=False, allow_null=True)

    def validate_blog_url(self, value):
        url = urlparse(value)
        if value and (url.scheme != "https" or url.username or url.query or url.fragment):
            raise ValidationError("Use a public HTTPS blog permalink without parameters.")
        return value


def validated(serializer, data):
    parsed = serializer(data=data)
    parsed.is_valid(raise_exception=True)
    return parsed.validated_data


def evidence(issue, key, *, image=False):
    if not key:
        return None
    asset = FileAsset.objects.filter(
        issue=issue,
        project_id=issue.project_id,
        workspace_id=issue.workspace_id,
        pk=key,
        entity_type=FileAsset.EntityTypeContext.ISSUE_ATTACHMENT,
        is_uploaded=True,
        is_deleted=False,
        is_archived=False,
    ).first()
    if not asset:
        raise ValidationError("Choose a completed attachment from this Review.")
    if image and not asset.attributes.get("type", "").startswith("image/"):
        raise ValidationError("Select a screenshot from this Review.")
    return asset
