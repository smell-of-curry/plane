# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Read-only, workspace-scoped mobile app distribution metadata and APK delivery."""

import hashlib
import json
import re
from pathlib import Path

from django.http import FileResponse
from rest_framework.exceptions import NotFound, PermissionDenied
from rest_framework.response import Response

from plane.db.models.project import ROLE

from .access import TeamView

ROOT = Path("/run/plane-mobile")
VERSION = re.compile(r"\A[0-9]+\.[0-9]+\.[0-9]+\Z")
IOS_INVITE = re.compile(r"\Ahttps://testflight\.apple\.com/join/[A-Za-z0-9]{6,32}\Z")
SHA256 = re.compile(r"\A[0-9a-f]{64}\Z")


def _manifest(workspace):
    try:
        data = json.loads((ROOT / "current.json").read_text())
    except (OSError, ValueError, UnicodeError):
        return None
    if not isinstance(data, dict) or data.get("workspace") != workspace:
        return None
    return data


def _ios(value):
    if not isinstance(value, dict) or not VERSION.fullmatch(str(value.get("version", ""))):
        return None
    build = value.get("build")
    if type(build) is not int or build < 1:
        return None
    invite = value.get("invite_url")
    if invite is not None and (not isinstance(invite, str) or not IOS_INVITE.fullmatch(invite)):
        invite = None
    return {"version": value["version"], "build": build, "invite_url": invite}


def _android(value):
    if not isinstance(value, dict) or not VERSION.fullmatch(str(value.get("version", ""))):
        return None
    build, size, digest, notes = value.get("build"), value.get("size"), value.get("sha256"), value.get("notes", "")
    if type(build) is not int or build < 1 or type(size) is not int or size < 1:
        return None
    if not isinstance(digest, str) or not SHA256.fullmatch(digest) or not isinstance(notes, str) or len(notes) > 1000:
        return None
    return {"version": value["version"], "build": build, "size": size, "sha256": digest, "notes": notes}


class MobileAppsView(TeamView):
    def initial(self, request, *args, **kwargs):
        super().initial(request, *args, **kwargs)
        if request.user.is_bot or self.membership.role <= ROLE.GUEST.value:
            raise PermissionDenied("Workspace member access required.")

    def get(self, request, slug):
        if slug != "pokebedrock":
            raise NotFound("Mobile apps unavailable.")
        data = _manifest(slug) or {}
        response = Response({"ios": _ios(data.get("ios")), "android": _android(data.get("android"))})
        response["Cache-Control"] = "private, no-store"
        return response


class MobileAndroidView(MobileAppsView):
    def get(self, request, slug):
        if slug != "pokebedrock":
            raise NotFound("Mobile apps unavailable.")
        manifest = _manifest(slug)
        package = _android(manifest.get("android")) if manifest else None
        if not package:
            raise NotFound("Android package unavailable.")
        filename = f"Plane-{package['version']}-{package['build']}.apk"
        path = ROOT / filename
        if path.is_symlink() or not path.is_file() or path.stat().st_size != package["size"]:
            raise NotFound("Android package unavailable.")
        source = path.open("rb")
        try:
            digest = hashlib.file_digest(source, "sha256")
            if digest.hexdigest() != package["sha256"]:
                raise NotFound("Android package unavailable.")
            source.seek(0)
            response = FileResponse(source, content_type="application/vnd.android.package-archive")
        except Exception:
            source.close()
            raise
        response["Content-Disposition"] = f'attachment; filename="{filename}"'
        response["Cache-Control"] = "private, no-store"
        return response
