# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

import os
from pathlib import Path
import shutil
import subprocess

import pytest


@pytest.mark.unit
@pytest.mark.skipif(not shutil.which("bash"), reason="Linux entrypoint requires bash")
def test_scheduler_replaces_wrapper_after_readiness_checks(tmp_path):
    entrypoint = Path(__file__).resolve().parents[4] / "bin" / "docker-entrypoint-beat.sh"
    for command, output in (("python", "$*"), ("celery", "$$ $*")):
        executable = tmp_path / command
        executable.write_text(f'#!/bin/sh\necho "{output}"\n')
        executable.chmod(0o700)
    with subprocess.Popen(
        ["bash", str(entrypoint)],
        cwd=tmp_path,
        env={**os.environ, "PATH": f"{tmp_path}:{os.environ['PATH']}"},
        stdout=subprocess.PIPE,
        text=True,
    ) as proc:
        output, _ = proc.communicate(timeout=10)
    assert proc.returncode == 0
    assert output.splitlines() == [
        "manage.py wait_for_db",
        "manage.py wait_for_migrations",
        f"{proc.pid} -A plane beat -l info",
    ]
