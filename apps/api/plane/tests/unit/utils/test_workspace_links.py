# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

import pytest
from django.test import override_settings

from plane.utils.workspace_links import workspace_web_path, workspace_web_url

pytestmark = pytest.mark.unit

ORIGIN = "https://plane.example.com"
SLUG = "acme"
OTHER = "other-ws"


@pytest.mark.parametrize(
    "suffix,expected",
    [
        ("/projects/p1/issues/i1/", f"/{SLUG}/projects/p1/issues/i1/"),
        ("/people/", f"/{SLUG}/people/"),
        ("/people/r1/?message=m1", f"/{SLUG}/people/r1/?message=m1"),
        ("/browse/W-1", f"/{SLUG}/browse/W-1"),
        ("/settings/account/notifications/", f"/{SLUG}/settings/account/notifications/"),
        ("/settings/webhooks/wh1", f"/{SLUG}/settings/webhooks/wh1"),
        ("/home/", f"/{SLUG}/home/"),
        ("", f"/{SLUG}/"),
    ],
)
def test_workspace_web_path_multi_tenant_default(suffix, expected):
    assert workspace_web_path(SLUG, suffix) == expected


@override_settings(SINGLE_WORKSPACE_SLUG=SLUG)
@pytest.mark.parametrize(
    "suffix,expected",
    [
        ("/projects/p1/issues/i1/", "/projects/p1/issues/i1/"),
        ("/people/", "/people/"),
        ("/browse/W-1", "/browse/W-1"),
        ("/settings/account/notifications/", "/settings/account/notifications/"),
        ("/home/", "/home/"),
        ("/projects/p1/issues", "/projects/p1/issues"),
    ],
)
def test_workspace_web_path_single_tenant_matching_slug(suffix, expected):
    assert workspace_web_path(SLUG, suffix) == expected


@override_settings(SINGLE_WORKSPACE_SLUG=SLUG)
def test_workspace_web_path_single_tenant_other_slug_unchanged():
    assert workspace_web_path(OTHER, "/projects/p1/issues/") == f"/{OTHER}/projects/p1/issues/"


@override_settings(SINGLE_WORKSPACE_SLUG="")
def test_workspace_web_path_empty_setting_is_multi_tenant():
    assert workspace_web_path(SLUG, "/people/") == f"/{SLUG}/people/"


@override_settings(SINGLE_WORKSPACE_SLUG=SLUG)
def test_single_workspace_home_and_repeated_separators():
    assert workspace_web_path(SLUG) == "/home/"
    assert workspace_web_path(SLUG, "/") == "/home/"
    assert workspace_web_url(None, SLUG, "//outside.example/path") == "/outside.example/path"


def test_workspace_web_url_with_origin():
    url = workspace_web_url(ORIGIN, SLUG, "/projects/p1/issues/i1/")
    assert url == f"{ORIGIN}/{SLUG}/projects/p1/issues/i1/"
    assert not url.startswith("//")


@override_settings(SINGLE_WORKSPACE_SLUG=SLUG)
def test_workspace_web_url_single_tenant_short_path():
    assert workspace_web_url(ORIGIN, SLUG, "/people/") == f"{ORIGIN}/people/"


def test_workspace_web_url_without_origin_returns_path_only():
    assert workspace_web_url(None, SLUG, "/people/") == f"/{SLUG}/people/"
    assert workspace_web_url("", SLUG, "/people/") == f"/{SLUG}/people/"


def test_workspace_web_url_strips_origin_trailing_slash():
    assert workspace_web_url(f"{ORIGIN}/", SLUG, "/people/") == f"{ORIGIN}/{SLUG}/people/"
