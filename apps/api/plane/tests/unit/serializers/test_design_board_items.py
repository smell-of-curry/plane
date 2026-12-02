# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only

from uuid import uuid4

import pytest

from plane.app.serializers.design_board import BoardItemSerializer
from plane.db.models import DesignBoard, DesignBoardItem


@pytest.mark.unit
@pytest.mark.parametrize(
    ("payload", "field"),
    [
        ({}, "kind"),
        ({"kind": "drawing", "points": [[0, 0]]}, "points"),
        ({"kind": "drawing", "points": [[0, "NaN"], [1, 0]]}, "points"),
        ({"kind": "note", "points": [[0, 0], [2, 1]]}, "points"),
        ({"kind": "note", "target_board_id": str(uuid4())}, "target_board_id"),
        ({"kind": "note", "asset_id": str(uuid4())}, "asset_id"),
        ({"kind": "note", "x": -1_000_001}, "x"),
        ({"kind": "comment", "text": "  "}, "text"),
    ],
)
def test_invalid_cards_report_the_offending_field(payload, field):
    serializer = BoardItemSerializer(data=payload, context={"board": DesignBoard()})
    assert not serializer.is_valid()
    assert field in serializer.errors


@pytest.mark.unit
def test_move_does_not_resubmit_existing_content():
    board = DesignBoard()
    note = DesignBoardItem(board=board, kind="note", text="Original note", x=10, y=100)
    serializer = BoardItemSerializer(note, data={"x": -25}, partial=True, context={"board": board})
    serializer.is_valid(raise_exception=True)
    assert serializer.validated_data == {"x": -25}
