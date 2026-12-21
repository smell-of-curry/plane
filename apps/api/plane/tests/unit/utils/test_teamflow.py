# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

from uuid import uuid4

import pytest
from rest_framework.exceptions import ValidationError

from plane.teamflow.graph import validate_edges
from plane.teamflow.templates import FlowInput

pytestmark = pytest.mark.unit


def test_parallel_and_independent_template():
    value = FlowInput(data={"request_id": str(uuid4()), "template": "feature"})
    assert value.is_valid(), value.errors
    plan, assets, coding, review = value.validated_data["steps"]
    assert plan["independent"]
    assert assets["blocked_by"] == coding["blocked_by"] == ["planning"]
    assert coding["relates_to"] == ["assets"]
    assert review["blocked_by"] == ["assets", "coding"]


@pytest.mark.parametrize(
    "steps",
    [
        [],
        [{"key": "coding"}, {"key": "coding"}],
        [{"key": "planning"}, {"key": "coding", "blocked_by": []}],
        [{"key": "planning"}, {"key": "coding", "blocked_by": ["review"]}],
        [{"key": "coding", "blocked_by": ["coding"]}],
        [{"key": "assets"}, {"key": "review", "independent": True, "blocked_by": ["assets"]}],
        [{"key": "assets"}, {"key": "review", "blocked_by": ["assets"], "relates_to": ["assets"]}],
        [
            {"key": "coding", "blocked_by": ["review"]},
            {"key": "assets", "blocked_by": ["coding"]},
            {"key": "review", "blocked_by": ["assets"]},
        ],
    ],
)
def test_rejects_invalid_steps(steps):
    flow = FlowInput(data={"request_id": str(uuid4()), "template": "custom", "steps": steps})
    assert not flow.is_valid()


def test_transitive_cycle_even_across_batch():
    with pytest.raises(ValidationError):
        validate_edges([("x", "y")], [("y", "z"), ("z", "x")])


def test_existing_unrelated_cycle_does_not_block_new_work():
    validate_edges([("x", "y"), ("y", "x")], [("a", "x"), ("b", "a")])


def test_long_dependency_chain_is_iterative():
    chain = [(index, index + 1) for index in range(4000)]
    with pytest.raises(ValidationError):
        validate_edges(chain, [(4000, 0)])
