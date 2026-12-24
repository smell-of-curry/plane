# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Explicit Apple upload of a previously approved IPA. No tester or release changes."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import plistlib
import subprocess
import tempfile
import zipfile

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("ipa", type=Path)
parser.add_argument("--sha256", required=True)
parser.add_argument("--upload", action="store_true", help="Send to App Store Connect after validation")
args = parser.parse_args()
root = Path(os.environ["PLANE_SIGNING_DIR"]).resolve()
key = json.loads((root / "apple.json").read_text())
identity = json.loads((root / "app.private.json").read_text())
if hashlib.sha256(args.ipa.read_bytes()).hexdigest() != args.sha256:
    raise SystemExit("Package digest differs from the approved IPA")
with zipfile.ZipFile(args.ipa) as ipa:
    meta, = [n for n in ipa.namelist() if n.startswith("Payload/") and n.endswith(".app/Info.plist") and n.count("/") == 2]
    info = plistlib.loads(ipa.read(meta))
    if info["CFBundleIdentifier"] != identity["identifier"]:
        raise SystemExit("Incorrect app")
    print("Apple package", info["CFBundleIdentifier"], info["CFBundleVersion"])

with tempfile.TemporaryDirectory() as tmp:
    private_keys = Path(tmp) / "private_keys"
    private_keys.mkdir(mode=0o700)
    (private_keys / f'AuthKey_{key["keyId"]}.p8').symlink_to(Path(key["keypath"]).resolve(strict=True))
    options = ["-f", str(args.ipa.resolve()), "-t", "ios", "--apiKey", key["keyId"], "--apiIssuer", key["issuer"]]
    for action in (["--validate-app", "--upload-app"] if args.upload else ["--validate-app"]):
        result = subprocess.run(["xcrun", "altool", action, *options], cwd=tmp,
                                env={**os.environ, "API_PRIVATE_KEYS_DIR": str(private_keys)})
        if result.returncode:
            raise SystemExit(f"Apple {action} failed")
