# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

from django.apps import AppConfig


class TeamFlowConfig(AppConfig):
    name = "plane.teamflow"
    verbose_name = "Module workflows"

    def ready(self):
        from . import signals  # noqa: F401
