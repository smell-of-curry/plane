# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only

from django.db import models

from .base import BaseModel
from .project import ROLE, ProjectBaseModel, ProjectMember, board_view_enabled


def board_role(user, workspace_slug, project_id):
    """Return the active project role with access to design boards, or None when Board is off."""
    if not user.is_authenticated:
        return None
    membership = (
        ProjectMember.objects.filter(
            member=user,
            is_active=True,
            project_id=project_id,
            project__deleted_at__isnull=True,
            workspace__slug=workspace_slug,
            workspace__deleted_at__isnull=True,
            workspace__workspace_member__member=user,
            workspace__workspace_member__deleted_at__isnull=True,
            workspace__workspace_member__is_active=True,
        )
        .filter(
            models.Q(role__in=[ROLE.ADMIN.value, ROLE.MEMBER.value]) | models.Q(project__guest_view_all_features=True)
        )
        .values_list("role", "project__icon_prop")
        .first()
    )
    if membership is None or not board_view_enabled(membership[1]):
        return None
    return membership[0]


class DesignBoard(ProjectBaseModel):
    name = models.CharField(max_length=255)

    class Meta:
        db_table = "design_boards"
        ordering = ("created_at", "id")


class DesignBoardItem(BaseModel):
    class Kind(models.TextChoices):
        NOTE = "note"
        COMMENT = "comment"
        IMAGE = "image"
        DRAWING = "drawing"
        BOARD = "board"

    board = models.ForeignKey(DesignBoard, on_delete=models.CASCADE, related_name="items")
    kind = models.CharField(max_length=10, choices=Kind.choices)
    x = models.IntegerField(default=0)
    y = models.IntegerField(default=0)
    width = models.PositiveIntegerField(default=240)
    height = models.PositiveIntegerField(default=160)
    text = models.TextField(blank=True)
    color = models.CharField(max_length=7, blank=True)
    points = models.JSONField(default=list, blank=True)
    asset = models.ForeignKey("db.FileAsset", null=True, on_delete=models.CASCADE, related_name="board_items")
    target_board = models.ForeignKey(DesignBoard, null=True, on_delete=models.CASCADE, related_name="incoming_links")

    class Meta:
        db_table = "design_board_items"
        ordering = ("created_at", "id")
