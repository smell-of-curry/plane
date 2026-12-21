# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

import uuid

from django.db import models
from django.db.models import Q


class Review(models.Model):
    """One per adopted issue. Pin the scope so moving an issue never moves private evidence."""

    issue = models.OneToOneField("db.Issue", primary_key=True, related_name="qa_review", on_delete=models.CASCADE)
    project = models.ForeignKey("db.Project", on_delete=models.CASCADE)
    workspace = models.ForeignKey("db.Workspace", on_delete=models.CASCADE)
    created_at = models.DateTimeField(auto_now_add=True)
    paused = models.BooleanField(default=False)
    checked_at = models.DateTimeField(null=True)
    observation = models.JSONField(default=dict)
    reason = models.CharField(max_length=400, default="Waiting for the first preview check.")


class Release(models.Model):
    """A human-owned record only. There are no publishing or deployment actions."""

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    project = models.ForeignKey("db.Project", on_delete=models.CASCADE)
    version = models.CharField(max_length=80)
    baseline = models.CharField(max_length=400, blank=True)
    target = models.CharField(max_length=200, blank=True)
    blog_url = models.URLField(blank=True, max_length=400)
    notes = models.TextField(blank=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=["project", "version"], name="teamqa_release_project_version"),
        ]


class Build(models.Model):
    """A single deployment of an exact candidate. Returning to old bytes starts another run."""

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    review = models.ForeignKey(Review, related_name="builds", on_delete=models.CASCADE)
    fingerprint = models.CharField(max_length=64)
    evidence = models.JSONField()
    verified_at = models.DateTimeField(auto_now_add=True)
    superseded_at = models.DateTimeField(null=True)
    prepared_at = models.DateTimeField(null=True)
    questions = models.TextField(blank=True)
    change = models.TextField(blank=True)
    risks = models.TextField(blank=True)
    approved_at = models.DateTimeField(null=True)
    approved_by = models.ForeignKey("db.User", null=True, on_delete=models.SET_NULL, related_name="+")
    release = models.ForeignKey(Release, null=True, on_delete=models.SET_NULL, related_name="builds")
    screenshot = models.ForeignKey("db.FileAsset", null=True, on_delete=models.SET_NULL, related_name="+")
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ["-verified_at"]
        constraints = [
            models.UniqueConstraint(
                fields=["review"], condition=Q(superseded_at__isnull=True), name="teamqa_one_current_build"
            ),
        ]


class Check(models.Model):
    class Status(models.TextChoices):
        UNTESTED = "untested"
        CLAIMED = "claimed"
        PASSED = "passed"
        FAILED = "failed"
        BLOCKED = "blocked"
        RETEST = "retest"
        EXCEPTION = "exception"

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    build = models.ForeignKey(Build, related_name="checks", on_delete=models.CASCADE)
    spec = models.JSONField()
    signature = models.CharField(max_length=64)
    status = models.CharField(max_length=12, choices=Status.choices, default=Status.UNTESTED)
    tester = models.ForeignKey("db.User", null=True, related_name="+", on_delete=models.SET_NULL)
    requested_tester = models.ForeignKey("db.User", null=True, related_name="+", on_delete=models.SET_NULL)
    bug = models.ForeignKey("db.Issue", null=True, related_name="+", on_delete=models.SET_NULL)
    previous = models.ForeignKey("self", null=True, related_name="+", on_delete=models.SET_NULL)
    created_at = models.DateTimeField(auto_now_add=True)
    revised_at = models.DateTimeField(null=True)

    class Meta:
        ordering = ["created_at", "id"]
        constraints = [
            models.UniqueConstraint(
                fields=["build", "signature"], condition=Q(revised_at__isnull=True), name="teamqa_unique_check"
            ),
        ]


class Record(models.Model):
    """Append-only evidence for tests, decisions, ownership changes, and release milestones."""

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    build = models.ForeignKey(Build, on_delete=models.CASCADE, related_name="records")
    test_case = models.ForeignKey(Check, on_delete=models.CASCADE, null=True, related_name="records")
    actor = models.ForeignKey("db.User", on_delete=models.SET_NULL, null=True, related_name="+")
    action = models.CharField(max_length=32)
    details = models.JSONField(default=dict)
    asset = models.ForeignKey("db.FileAsset", on_delete=models.SET_NULL, null=True, related_name="+")
    at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["-at", "-id"]


class Notice(models.Model):
    """One durable receipt per recipient and purpose, committed with the delivery outbox."""

    key = models.CharField(primary_key=True, max_length=180)
    build = models.ForeignKey(Build, on_delete=models.CASCADE)
    created_at = models.DateTimeField(auto_now_add=True)
