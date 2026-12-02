# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only

from django.db import transaction
from django.shortcuts import get_object_or_404
from django.utils import timezone
from rest_framework import status
from rest_framework.exceptions import PermissionDenied
from rest_framework.permissions import SAFE_METHODS, BasePermission
from rest_framework.response import Response

from plane.app.serializers.design_board import BoardItemSerializer, DesignBoardSerializer
from plane.app.views.base import BaseAPIView
from plane.db.models import DesignBoard, DesignBoardItem
from plane.db.models.design_board import board_role
from plane.db.models.project import ROLE


class DesignBoardPermission(BasePermission):
    def has_permission(self, request, view):
        role = board_role(request.user, view.workspace_slug, view.project_id)
        view.board_role = role
        return role is not None and (request.method in SAFE_METHODS or role >= ROLE.MEMBER.value)


class ProjectBoardEndpoint(BaseAPIView):
    permission_classes = [DesignBoardPermission]

    def boards(self):
        return DesignBoard.objects.filter(workspace__slug=self.workspace_slug, project_id=self.project_id)

    def board(self):
        return get_object_or_404(self.boards(), id=self.kwargs["board_id"])


class DesignBoardListEndpoint(ProjectBoardEndpoint):
    def get(self, request, slug, project_id):
        return Response(DesignBoardSerializer(self.boards(), many=True).data)

    def post(self, request, slug, project_id):
        serializer = DesignBoardSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        serializer.save(project_id=project_id, created_by_id=request.user.id)
        return Response(serializer.data, status=status.HTTP_201_CREATED)


class DesignBoardDetailEndpoint(ProjectBoardEndpoint):
    def get(self, request, slug, project_id, board_id):
        board = self.board()
        items = board.items.select_related("created_by", "asset__workspace").filter(
            target_board__deleted_at__isnull=True, asset__deleted_at__isnull=True
        )
        return Response({**DesignBoardSerializer(board).data, "items": BoardItemSerializer(items, many=True).data})

    @transaction.atomic
    def patch(self, request, slug, project_id, board_id):
        board = get_object_or_404(self.boards().select_for_update(), pk=board_id)
        serializer = DesignBoardSerializer(board, data=request.data, partial=True)
        serializer.is_valid(raise_exception=True)
        serializer.save()
        return Response(serializer.data)

    @transaction.atomic
    def delete(self, request, slug, project_id, board_id):
        board = get_object_or_404(self.boards().select_for_update(), pk=board_id)
        if self.board_role != ROLE.ADMIN.value and board.created_by_id != request.user.id:
            raise PermissionDenied("Only the creator or a project administrator can delete this board.")
        # Retain cards, links and uploaded files alongside the soft-deleted board.
        # All board and image read paths check the board's active row.
        DesignBoard.objects.filter(pk=board.pk).update(deleted_at=timezone.now(), updated_by=request.user)
        return Response(status=status.HTTP_204_NO_CONTENT)


class BoardItemListEndpoint(ProjectBoardEndpoint):
    def post(self, request, slug, project_id, board_id):
        board = self.board()
        serializer = BoardItemSerializer(data=request.data, context={"board": board})
        serializer.is_valid(raise_exception=True)
        serializer.validated_data.pop("expected_updated_at", None)
        serializer.save(board=board, created_by_id=request.user.id)
        return Response(serializer.data, status=status.HTTP_201_CREATED)


class BoardItemDetailEndpoint(ProjectBoardEndpoint):
    def item(self, board):
        return get_object_or_404(board.items.select_for_update(), id=self.kwargs["item_id"])

    @transaction.atomic
    def patch(self, request, slug, project_id, board_id, item_id):
        board = self.board()
        item = self.item(board)
        serializer = BoardItemSerializer(item, data=request.data, partial=True, context={"board": board})
        serializer.is_valid(raise_exception=True)
        expected = serializer.validated_data.pop("expected_updated_at", None)
        if expected is not None and expected != item.updated_at:
            return Response(
                {"detail": "This item has changed. Reload it before editing."}, status=status.HTTP_409_CONFLICT
            )
        if item.kind == DesignBoardItem.Kind.COMMENT and "text" in serializer.validated_data:
            if item.created_by_id != request.user.id:
                raise PermissionDenied("Only the author can edit this comment.")
        serializer.save()
        return Response(serializer.data)

    @transaction.atomic
    def delete(self, request, slug, project_id, board_id, item_id):
        item = self.item(self.board())
        if item.kind == DesignBoardItem.Kind.COMMENT and item.created_by_id != request.user.id:
            if self.board_role != ROLE.ADMIN.value:
                raise PermissionDenied("Only the author or a project administrator can delete this comment.")
        # Board items have no children. Marking this row deleted inside the lock
        # keeps concurrent edits and removals ordered without a background cascade.
        DesignBoardItem.objects.filter(pk=item.pk).delete()
        return Response(status=status.HTTP_204_NO_CONTENT)
