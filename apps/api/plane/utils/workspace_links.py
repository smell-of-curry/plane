# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Canonical web app paths and URLs for workspace-scoped links emitted by the backend."""

from django.conf import settings


def _short_workspace_paths(slug: str) -> bool:
    single = getattr(settings, "SINGLE_WORKSPACE_SLUG", None)
    return bool(single) and str(slug) == str(single)


def _normalize_suffix(suffix: str) -> str:
    if not suffix:
        return ""
    return "/" + suffix.lstrip("/\\")


def workspace_web_path(slug: str, suffix: str = "") -> str:
    """
    Build a web app path for a workspace.

    When SINGLE_WORKSPACE_SLUG is set and equals slug, omit the /{slug} prefix so
    paths are /projects/..., /people/..., /settings/..., /home/..., etc.
    """
    suffix = _normalize_suffix(suffix)
    if _short_workspace_paths(slug):
        return suffix if suffix not in ("", "/") else "/home/"
    if not suffix:
        return f"/{slug}/"
    return f"/{slug}{suffix}"


def workspace_web_url(origin: str | None, slug: str, suffix: str = "") -> str:
    """
    Absolute URL when origin is non-empty; otherwise the path only.
    Never returns a scheme-relative URL (//host/...).
    """
    path = workspace_web_path(slug, suffix)
    if not origin:
        return path
    base = origin.rstrip("/")
    if not base or base.startswith("//"):
        return path
    return f"{base}{path}"
