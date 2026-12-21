# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Workflow records augment the existing module, issue and relation tables.

No implicit enrolment: a matching short title, assignment or webhook alone
cannot create a FlowStep. Soft deletion is checked at every use, including
callbacks. The records survive a recycle-bin restore with their history.
"""

from uuid import uuid4

from django.conf import settings
from django.db import models
from django.db.models import Q


class Brief(models.Model):
    # A cross-project move must never carry a private decision history into
    # the destination project. Unscoped rows are inaccessible by default.
    project_id = models.UUIDField(null=True)
    workspace_id = models.UUIDField(null=True)
    issue = models.OneToOneField("db.Issue", on_delete=models.CASCADE, primary_key=True)
    version = models.PositiveIntegerField(default=0)
    outcome = models.TextField(blank=True)
    requirements = models.TextField(blank=True)
    acceptance = models.TextField(blank=True)
    decisions = models.TextField(blank=True)
    questions = models.TextField(blank=True)
    sources = models.TextField(blank=True)
    updated_by = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True)
    updated_at = models.DateTimeField(auto_now=True)


class BriefRevision(models.Model):
    id = models.UUIDField(default=uuid4, primary_key=True)
    brief = models.ForeignKey(Brief, on_delete=models.CASCADE, related_name="revisions")
    version = models.PositiveIntegerField()
    snapshot = models.JSONField()
    actor = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=["brief", "version"], name="teamflow_brief_revision"),
        ]
        ordering = ["-version"]


class Application(models.Model):
    """One stable template application, including the idempotency boundary."""

    module = models.OneToOneField("db.Module", on_delete=models.CASCADE, primary_key=True)
    project = models.ForeignKey("db.Project", on_delete=models.CASCADE)
    request_id = models.UUIDField(default=uuid4)
    payload_hash = models.CharField(max_length=64)
    template = models.CharField(max_length=32)
    repositories = models.JSONField(default=list)
    qa = models.TextField(blank=True)
    creator = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=["project", "request_id"], name="teamflow_once_per_request"),
        ]


class StepStatus(models.TextChoices):
    IDLE = "idle"
    HELD = "held"
    QUEUED = "queued"
    RUNNING = "running"
    WAITING = "waiting"
    DELIVERED = "delivered"
    PAUSED = "paused"
    CANCELLED = "cancelled"
    MANUAL = "manual"
    FAILED = "failed"


class FlowStep(models.Model):
    """An immutable stage identity, independent of the editable work item name."""

    issue = models.OneToOneField("db.Issue", on_delete=models.CASCADE, primary_key=True)
    module = models.ForeignKey("db.Module", on_delete=models.CASCADE, related_name="workflow_steps")
    key = models.CharField(max_length=40)
    independent = models.BooleanField(default=False)
    role = models.CharField(max_length=32, blank=True)
    agent = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, on_delete=models.SET_NULL)
    status = models.CharField(max_length=16, choices=StepStatus.choices, default=StepStatus.IDLE, db_index=True)
    hold = models.CharField(max_length=512, blank=True)
    summary = models.TextField(blank=True)
    checkpoint = models.TextField(blank=True)
    # A revision fence for approved requirements. Edited plans must be
    # completed again after a substantive change to an already running job.
    plan_version = models.CharField(max_length=64, blank=True)
    delivered_heads = models.JSONField(default=list)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=["module", "key"], name="teamflow_one_stage"),
        ]


class RunPhase(models.TextChoices):
    QUEUED = "queued"
    RUNNING = "running"
    STOPPING = "stopping"
    STOPPED = "stopped"
    WAITING = "waiting"
    DELIVERED = "delivered"
    FAILED = "failed"


LIVE_PHASES = (RunPhase.QUEUED, RunPhase.RUNNING, RunPhase.STOPPING)


class WorkRun(models.Model):
    """A run UUID fences stale results and doubles as the external dispatch key."""

    id = models.UUIDField(default=uuid4, primary_key=True)
    step = models.ForeignKey(FlowStep, on_delete=models.CASCADE, related_name="runs")
    agent_id = models.UUIDField()
    phase = models.CharField(max_length=16, choices=RunPhase.choices, default=RunPhase.QUEUED)
    input_hash = models.CharField(max_length=64)
    accepted_at = models.DateTimeField(null=True)
    next_check = models.DateTimeField(null=True)
    attempts = models.PositiveIntegerField(default=0)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=["step"], condition=Q(phase__in=LIVE_PHASES), name="teamflow_one_live_run"),
        ]
        indexes = [models.Index(fields=["phase", "next_check"], name="teamflow_recovery")]


class Handoff(models.Model):
    id = models.UUIDField(default=uuid4, primary_key=True)
    step = models.ForeignKey(FlowStep, on_delete=models.CASCADE, related_name="handoffs")
    request_id = models.UUIDField(unique=True)
    recipient_id = models.UUIDField()
    kind = models.CharField(max_length=16)
    blocking = models.BooleanField(default=True)
    resolved_at = models.DateTimeField(null=True)
    created_at = models.DateTimeField(auto_now_add=True)


class Event(models.Model):
    id = models.UUIDField(default=uuid4, primary_key=True)
    step = models.ForeignKey(FlowStep, on_delete=models.CASCADE, related_name="events")
    run = models.ForeignKey(WorkRun, null=True, on_delete=models.CASCADE)
    actor_id = models.UUIDField(null=True)
    action = models.CharField(max_length=32)
    summary = models.TextField(blank=True)
    dedupe = models.CharField(max_length=64, null=True)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=["step", "dedupe"], name="teamflow_event_once"),
        ]
        ordering = ["-created_at"]
