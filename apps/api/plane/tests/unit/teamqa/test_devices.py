# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

import pytest

from plane.teamqa.devices import covers_device

pytestmark = pytest.mark.unit


@pytest.mark.parametrize(
    "required,device,model,expected",
    [
        ("Any", "Handheld", "", True),
        ("Any", "", "", False),
        ("PC", "Windows 11", "", True),
        ("PC", "Win10", "", True),
        ("PC", "PC", "Home desktop", True),
        ("Mobile", "iPhone 16 Pro", "", True),
        ("Mobile", "iPadOS 19", "", True),
        ("Mobile", "Android", "Pixel 8", True),
        ("Xbox", "Xbox Series X", "", True),
        ("PlayStation", "PS5 Pro", "", True),
        ("PlayStation", "Play Station 4", "", True),
        ("Nintendo Switch", "Switch OLED", "", True),
        ("Nintendo Switch", "Nintendo Switch 2", "", True),
        ("PlayStation", "Xbox", "Series S", False),
        ("PC", "Unknown", "", False),
        ("PC", "NPC", "", False),
        ("PC", "Windows / Android", "", False),
        ("PC", "PC", "PS5", False),
        ("Xbox", "Xbox", "iPhone 14", False),
        ("Mobile", "PC", "Android emulator", False),
    ],
)
def test_covers_device(required, device, model, expected):
    assert covers_device(required, {"device": device, "device_model": model}) is expected
