# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Dispatch an unsigned native build. Only public configuration and a public certificate leave this host."""
import json
from pathlib import Path
import subprocess
import sys

platform, number, ref, identity, recipient = sys.argv[1:]
if platform not in ("android", "ios") or not number.isdecimal() or not 1 <= int(number) <= 2100000000:
    raise SystemExit("Expected android or ios and a positive build number")
config = json.loads(Path(identity).read_text())
public = {k: config[k] for k in ("name", "identifier", "scheme", "slug", "workspace", "origin", "projectId", "owner")}
cert = subprocess.check_output(["openssl", "x509", "-in", recipient], text=True)
payload = dict(build_number=number, identity=json.dumps(public), recipient=cert)
subprocess.run(["gh", "workflow", "run", f"mobile-{platform}.yml", "--ref", ref, "--json"],
               input=json.dumps(payload), text=True, check=True)
