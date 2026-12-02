# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only

from math import isfinite

from rest_framework import serializers

from plane.db.models import DesignBoard, DesignBoardItem, FileAsset


class DesignBoardSerializer(serializers.ModelSerializer):
    class Meta:
        model = DesignBoard
        fields = ("id", "name", "created_by", "created_at", "updated_at")
        read_only_fields = ("id", "created_by", "created_at", "updated_at")


class BoardItemSerializer(serializers.ModelSerializer):
    author_name = serializers.CharField(source="created_by.display_name", read_only=True, default="")
    asset_url = serializers.CharField(source="asset.asset_url", read_only=True, default=None)
    asset_id = serializers.UUIDField(required=False, allow_null=True)
    target_board_id = serializers.UUIDField(required=False, allow_null=True)
    color = serializers.RegexField(r"^#[a-fA-F0-9]{6}\Z", required=False, allow_blank=True)
    text = serializers.CharField(max_length=16_000, required=False, allow_blank=True, trim_whitespace=False)
    x = serializers.IntegerField(min_value=-1_000_000, max_value=1_000_000, required=False)
    y = serializers.IntegerField(min_value=-1_000_000, max_value=1_000_000, required=False)
    width = serializers.IntegerField(min_value=1, max_value=100_000, required=False)
    height = serializers.IntegerField(min_value=1, max_value=100_000, required=False)
    points = serializers.ListField(
        child=serializers.ListField(
            child=serializers.FloatField(min_value=-100_000, max_value=100_000), min_length=2, max_length=2
        ),
        min_length=2,
        max_length=8192,
        required=False,
    )
    expected_updated_at = serializers.DateTimeField(required=False, write_only=True)

    class Meta:
        model = DesignBoardItem
        fields = (
            "id",
            "kind",
            "x",
            "y",
            "width",
            "height",
            "text",
            "color",
            "points",
            "asset_id",
            "asset_url",
            "target_board_id",
            "created_by",
            "author_name",
            "created_at",
            "updated_at",
            "expected_updated_at",
        )
        read_only_fields = ("id", "created_by", "created_at", "updated_at")

    def validate_points(self, points):
        if not all(isfinite(coordinate) for point in points for coordinate in point):
            raise serializers.ValidationError("Coordinates must be finite numbers.")
        return points

    def validate(self, attrs):
        if self.instance and any(key in attrs for key in ("kind", "asset_id", "target_board_id")):
            raise serializers.ValidationError("An item's type, image and linked board are fixed after creation.")
        kind = self.instance.kind if self.instance else attrs["kind"]
        board = self.context["board"]
        if kind == DesignBoardItem.Kind.COMMENT and (not self.instance or "text" in attrs):
            if not attrs.get("text", "").strip():
                raise serializers.ValidationError({"text": "Write a comment."})
        if kind == DesignBoardItem.Kind.IMAGE and not self.instance:
            if not FileAsset.objects.filter(
                id=attrs.get("asset_id"),
                workspace_id=board.workspace_id,
                project_id=board.project_id,
                entity_type=FileAsset.BOARD_IMAGE,
                entity_identifier=str(board.id),
                is_uploaded=True,
                is_deleted=False,
            ).exists():
                raise serializers.ValidationError({"asset_id": "Choose an uploaded image from this board."})
        elif attrs.get("asset_id"):
            raise serializers.ValidationError({"asset_id": "Only image items can have an image."})

        if kind == DesignBoardItem.Kind.BOARD and not self.instance:
            if (
                not DesignBoard.objects.filter(
                    id=attrs.get("target_board_id"), workspace_id=board.workspace_id, project_id=board.project_id
                )
                .exclude(id=board.id)
                .exists()
            ):
                raise serializers.ValidationError({"target_board_id": "Choose another board in this project."})
        elif attrs.get("target_board_id"):
            raise serializers.ValidationError({"target_board_id": "Only board links can have a target."})

        if kind == DesignBoardItem.Kind.DRAWING and not self.instance and not attrs.get("points"):
            raise serializers.ValidationError({"points": "A drawing needs at least two points."})
        if "points" in attrs and kind != DesignBoardItem.Kind.DRAWING:
            raise serializers.ValidationError({"points": "Only drawings can have points."})
        return attrs
