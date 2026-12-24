# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Sign a native build on the owner's machine. There is no distribution step."""
import argparse
import datetime
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import secrets
import shutil
import subprocess
import tempfile
from urllib.parse import urlsplit


def require(condition, message):
    if not condition:
        raise SystemExit(message)


def run(*argv, data=None):
    # Do not include arguments in errors. Some Apple tools take passwords as arguments.
    result = subprocess.run(argv, input=data, stdout=subprocess.PIPE)
    require(result.returncode == 0, f"{argv[0]} failed ({result.returncode})")
    return result.stdout


def android(base, credentials, identity, source, dest, build):
    key = credentials["android"]["keystore"]
    signer = ["java", "-jar", os.environ["APKSIGNER_JAR"]] if "APKSIGNER_JAR" in os.environ else ["apksigner"]
    badging = run("aapt", "dump", "badging", source).decode()
    header = re.search(r"^package: name='([^']+)' versionCode='([0-9]+)'", badging, re.MULTILINE)
    require(header, "Unreadable Android manifest")
    package, version = header.groups()
    require(package == identity["identifier"] and version == build, "APK identifier or build number mismatch")
    passwords = [key["keystorePassword"], key.get("keyPassword") or key["keystorePassword"]]
    run(*signer, "sign", "--ks", base / key["keystorePath"], "--ks-key-alias", key["keyAlias"],
        "--ks-pass", "stdin", "--key-pass", "stdin", "--v4-signing-enabled", "false",
        "--out", dest, source, data=("\n".join(passwords) + "\n").encode())
    report = run(*signer, "verify", "--verbose", "--print-certs", dest).decode()
    require("Verified using v2 scheme (APK Signature Scheme v2): true" in report, "Missing APK v2 signature")
    fingerprints = re.findall(r"certificate SHA-256 digest:\s*([a-fA-F0-9]+)", report)
    links = json.loads((base / "assetlinks.json").read_text())
    allowed = {fp.replace(":", "").lower() for row in links if row["target"].get("package_name") == package
               for fp in row["target"]["sha256_cert_fingerprints"]}
    require(len(fingerprints) == 1 and fingerprints[0].lower() in allowed, "APK signing key mismatch")


def ios(base, credentials, identity, source, dest, build):
    config = credentials["ios"]
    profile = base / config["provisioningProfilePath"]
    cert = config["distributionCertificate"]
    payload = plistlib.loads(run("security", "cms", "-D", "-i", profile))
    perms = payload["Entitlements"]
    team = perms["com.apple.developer.team-identifier"]
    app_id = team + "." + identity["identifier"]
    require(perms["application-identifier"] == app_id and perms["aps-environment"] == "production"
            and not perms.get("get-task-allow") and not payload.get("ProvisionedDevices")
            and not payload.get("ProvisionsAllDevices") and perms.get("beta-reports-active")
            and payload["ExpirationDate"] > datetime.datetime.now(datetime.timezone.utc).replace(tzinfo=None),
            "An active App Store distribution profile for this application is required")
    original, = (source / "Products/Applications").glob("*.app")
    info = plistlib.loads((original / "Info.plist").read_bytes())
    require(info["CFBundleIdentifier"] == identity["identifier"] and info["CFBundleVersion"] == build
            and info["CFBundleDisplayName"] == identity["name"], "Archive identifier, build or name mismatch")
    require(not list(original.rglob("*.appex")), "Extensions require separate profiles")
    with tempfile.TemporaryDirectory(dir=dest.parent) as tmp:
        root = Path(tmp)
        app = root / "Payload" / original.name
        shutil.copytree(original, app, symlinks=True)
        shutil.copyfile(profile, app / "embedded.mobileprovision")
        domain = "applinks:" + urlsplit(identity["origin"]).hostname
        entitlements = {
            "application-identifier": app_id,
            "com.apple.developer.team-identifier": team,
            "com.apple.developer.associated-domains": [domain],
            "aps-environment": "production",
            "keychain-access-groups": [app_id],
            "get-task-allow": False,
            "beta-reports-active": True,
        }
        ent = root / "app.plist"
        ent.write_bytes(plistlib.dumps(entitlements))
        chain = str(root / "plane.keychain-db")
        password = secrets.token_hex(32)
        run("security", "create-keychain", "-p", password, chain)
        try:
            run("security", "unlock-keychain", "-p", password, chain)
            run("security", "import", base / cert["path"], "-k", chain, "-P", cert["password"],
                "-T", "/usr/bin/codesign")
            run("security", "set-key-partition-list", "-S", "apple-tool:,apple:", "-s", "-k", password, chain)
            valid = run("security", "find-identity", "-v", "-p", "codesigning", chain).decode()
            matches = [hashlib.sha1(c).hexdigest().upper() for c in payload["DeveloperCertificates"]]
            fingerprint, = [item for item in matches if item in valid]
            sign = ["codesign", "--force", "--sign", fingerprint, "--keychain", chain, "--timestamp=none"]
            for item in sorted((app / "Frameworks").glob("*"), key=str):
                if item.suffix in (".framework", ".dylib"):
                    run(*sign, item)
            run(*sign, "--generate-entitlement-der", "--entitlements", ent, app)
            run("codesign", "--verify", "--deep", "--strict", app)
            run("ditto", "-c", "-k", "--keepParent", "--norsrc", root / "Payload", dest)
        finally:
            run("security", "delete-keychain", chain)


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("platform", choices=["ios", "android"])
    parser.add_argument("build")
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    base = Path(os.environ["PLANE_SIGNING_DIR"]).resolve()
    require(not base.stat().st_mode & 0o077, "Signing directory must be owner-only")
    credentials = json.loads((base / "credentials.json").read_text())
    identity = json.loads((base / "app.private.json").read_text())
    require(not args.output.exists(), "Refusing to overwrite an existing signed package")
    with tempfile.TemporaryDirectory(dir=args.output.parent) as private:
        staged = Path(private) / args.output.name
        sign = ios if args.platform == "ios" else android
        sign(base, credentials, identity, args.source.resolve(), staged, args.build)
        os.link(staged, args.output)
    print(args.output.name, hashlib.sha256(args.output.read_bytes()).hexdigest())
