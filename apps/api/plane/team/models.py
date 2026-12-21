# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

import uuid

from django.db import models
from django.utils.timezone import now


class Record(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    created_at = models.DateTimeField(default=now)

    class Meta:
        abstract = True


class Profile(Record):
    workspace = models.ForeignKey("db.Workspace", on_delete=models.CASCADE)
    user = models.ForeignKey("db.User", related_name="team_profiles", on_delete=models.CASCADE)
    role = models.CharField(max_length=100, blank=True)
    team = models.CharField(max_length=100, blank=True)
    skills = models.TextField(blank=True)
    focus = models.TextField(blank=True)
    availability = models.CharField(max_length=120, blank=True)
    timezone = models.CharField(max_length=64, default="UTC")
    backup = models.CharField(max_length=100, blank=True)
    devices = models.JSONField(default=list)
    preferences = models.JSONField(default=dict)
    visited = models.DateTimeField(null=True)

    class Meta:
        unique_together = ("workspace", "user")


class Agent(Record):
    profile = models.OneToOneField(Profile, on_delete=models.CASCADE)
    owner = models.ForeignKey("db.User", on_delete=models.PROTECT)
    role = models.CharField(max_length=32)
    space = models.CharField(max_length=128)
    bot = models.CharField(max_length=128)
    projects = models.ManyToManyField("db.Project", blank=True)
    paused = models.BooleanField(default=True)
    permissions = models.JSONField(default=list)
    concurrency = models.PositiveSmallIntegerField(default=2)
    daily_limit = models.PositiveIntegerField(default=30)

    class Meta:
        unique_together = ("space", "bot")


class Room(Record):
    workspace = models.ForeignKey("db.Workspace", on_delete=models.CASCADE)
    project = models.ForeignKey("db.Project", null=True, on_delete=models.CASCADE)
    issue = models.ForeignKey("db.Issue", null=True, on_delete=models.CASCADE)
    creator = models.ForeignKey("db.User", null=True, on_delete=models.SET_NULL)
    kind = models.CharField(max_length=12)
    name = models.CharField(max_length=140, blank=True)
    identity = models.CharField(max_length=200, null=True)
    purpose = models.CharField(max_length=32, blank=True)
    updated_at = models.DateTimeField(default=now, db_index=True)

    class Meta:
        unique_together = ("workspace", "identity")


class Participant(Record):
    room = models.ForeignKey(Room, related_name="participants", on_delete=models.CASCADE)
    user = models.ForeignKey("db.User", on_delete=models.CASCADE)
    pinned = models.BooleanField(default=False)
    muted = models.BooleanField(default=False)
    read = models.BigIntegerField(default=0)
    typing_until = models.DateTimeField(null=True)

    class Meta:
        unique_together = ("room", "user")


class Message(models.Model):
    id = models.BigAutoField(primary_key=True)
    room = models.ForeignKey(Room, related_name="messages", on_delete=models.CASCADE)
    author = models.ForeignKey("db.User", null=True, on_delete=models.SET_NULL)
    client_id = models.UUIDField(default=uuid.uuid4)
    text = models.TextField()
    parent = models.ForeignKey("self", null=True, on_delete=models.SET_NULL)
    mentions = models.JSONField(default=list)
    reactions = models.JSONField(default=dict)
    created_at = models.DateTimeField(default=now)
    edited_at = models.DateTimeField(null=True)
    deleted = models.BooleanField(default=False)
    item = models.ForeignKey("db.Issue", null=True, on_delete=models.SET_NULL)

    class Meta:
        unique_together = ("room", "author", "client_id")
        indexes = [models.Index(fields=["room", "id"])]


class File(Record):
    message = models.ForeignKey(Message, related_name="files", on_delete=models.CASCADE)
    name = models.CharField(max_length=255)
    type = models.CharField(max_length=128)
    size = models.PositiveIntegerField()
    object_key = models.CharField(max_length=256, unique=True)


class Request(Record):
    message = models.OneToOneField(Message, on_delete=models.CASCADE)
    recipient = models.ForeignKey("db.User", on_delete=models.CASCADE)
    issue = models.ForeignKey("db.Issue", null=True, on_delete=models.CASCADE)
    kind = models.CharField(max_length=32)
    answer = models.TextField(blank=True)
    resolved_at = models.DateTimeField(null=True)


class Update(Record):
    project = models.ForeignKey("db.Project", on_delete=models.CASCADE)
    author = models.ForeignKey("db.User", null=True, on_delete=models.SET_NULL)
    text = models.TextField()
    kind = models.CharField(max_length=32, default="update")
    item = models.ForeignKey("db.Issue", null=True, on_delete=models.CASCADE)


class Audit(Record):
    workspace = models.ForeignKey("db.Workspace", on_delete=models.CASCADE)
    actor = models.ForeignKey("db.User", null=True, on_delete=models.SET_NULL)
    action = models.CharField(max_length=64)
    target = models.CharField(max_length=128)
    detail = models.JSONField(default=dict)


class Alert(Record):
    workspace = models.ForeignKey("db.Workspace", on_delete=models.CASCADE)
    recipient = models.ForeignKey("db.User", on_delete=models.CASCADE)
    project = models.ForeignKey("db.Project", null=True, on_delete=models.CASCADE)
    issue = models.ForeignKey("db.Issue", null=True, on_delete=models.CASCADE)
    message = models.ForeignKey(Message, null=True, on_delete=models.CASCADE)
    kind = models.CharField(max_length=32)
    text = models.TextField()
    key = models.CharField(max_length=256)
    read_at = models.DateTimeField(null=True)
    email_status = models.CharField(max_length=24, default="queued")
    push_status = models.CharField(max_length=24, default="queued")
    due = models.DateTimeField(default=now, db_index=True)
    attempts = models.PositiveSmallIntegerField(default=0)
    updated_at = models.DateTimeField(default=now)
    receipt = models.JSONField(default=dict)

    class Meta:
        unique_together = ("workspace", "recipient", "key")


class Job(Record):
    agent = models.ForeignKey(Agent, on_delete=models.CASCADE)
    key = models.CharField(max_length=256, unique=True)
    kind = models.CharField(max_length=32)
    project = models.ForeignKey("db.Project", null=True, on_delete=models.CASCADE)
    issue = models.ForeignKey("db.Issue", null=True, on_delete=models.CASCADE)
    message = models.ForeignKey(Message, null=True, on_delete=models.CASCADE)
    context = models.JSONField(default=dict)
    result = models.JSONField(default=dict)
    status = models.CharField(max_length=32, default="pending", db_index=True)
    external_id = models.CharField(max_length=128, blank=True)
    updated_at = models.DateTimeField(default=now)
    attempts = models.PositiveSmallIntegerField(default=0)
    depth = models.PositiveSmallIntegerField(default=0)
    due = models.DateTimeField(default=now, db_index=True)


class Device(Record):
    profile = models.ForeignKey(Profile, on_delete=models.CASCADE)
    token = models.CharField(max_length=256, unique=True)
