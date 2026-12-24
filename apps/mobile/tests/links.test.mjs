/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  alreadyLinkedMessage,
  asIssueLinks,
  attachablePage,
  clipTitle,
  duplicateLink,
  issueLinksPath,
  linkLabel,
  nativeLinkRoute,
  normalizeLinkUrl,
  pageFromUrl,
  pageRoute,
  pageWebUrl,
  projectPagesPath,
  safeOpenUrl,
  sameLinkUrl,
} from "../lib/links.ts";

const deploy = { slug: "team", origin: "https://plane.example.com" };
const project = "beefee00-a72f-4bdd-a4e1-1234c0de2012";
const issue = "11111111-2222-3333-4444-555555555555";
const page = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const folder = "ffffffff-1111-4222-8333-444444444444";
const nested = "99999999-aaaa-4bbb-8ccc-dddddddddddd";
const archived = "12345678-aaaa-4bbb-8ccc-ddddeeeeffff";

test("issue link and page list paths stay on the authorized Plane routes", () => {
  assert.equal(
    issueLinksPath("team", project, issue),
    "/api/workspaces/team/projects/" + project + "/issues/" + issue + "/issue-links/"
  );
  assert.equal(projectPagesPath("team", project), "/api/workspaces/team/projects/" + project + "/pages/");
  assert.equal(
    projectPagesPath("team", project, folder),
    "/api/workspaces/team/projects/" + project + "/pages/?parent=" + folder
  );
});

test("page attach uses the canonical workspace page URL and native reader route", () => {
  assert.equal(pageWebUrl(deploy.origin, deploy.slug, project, page), deploy.origin + "/projects/" + project + "/pages/" + page + "/");
  assert.equal(pageRoute(project, page), "/page?project=" + project + "&page=" + page);
  assert.equal(pageRoute("bad", page), null);
});

test("single workspace page URLs resolve with or without the slug", () => {
  const full = deploy.origin + "/team/projects/" + project + "/pages/" + page + "/";
  const short = deploy.origin + "/projects/" + project + "/pages/" + page;
  const relative = "/projects/" + project + "/pages/" + page;
  assert.deepEqual(pageFromUrl(full, deploy), { project, page });
  assert.deepEqual(pageFromUrl(short, deploy), { project, page });
  assert.equal(nativeLinkRoute(full, deploy), pageRoute(project, page));
  assert.equal(nativeLinkRoute(short, deploy), pageRoute(project, page));
  assert.equal(nativeLinkRoute(normalizeLinkUrl(relative, deploy.origin, deploy.slug), deploy), pageRoute(project, page));
  assert.equal(pageFromUrl(deploy.origin + "/other/projects/" + project + "/pages/" + page, deploy), null);
  assert.equal(nativeLinkRoute("https://evil.example/projects/" + project + "/pages/" + page, deploy), null);
});

test("work item URLs still open the native item screen", () => {
  assert.equal(
    nativeLinkRoute(deploy.origin + "/team/projects/" + project + "/issues/" + issue, deploy),
    "/item?project=" + project + "&issue=" + issue
  );
  assert.equal(
    nativeLinkRoute("/projects/" + project + "/issues/" + issue + "/#qa", deploy),
    "/review?project=" + project + "&issue=" + issue
  );
});

test("unsafe schemes, credentials and junk never become openable links", () => {
  for (const value of [
    "javascript:alert(1)",
    "data:text/html,hi",
    "file:///etc/passwd",
    "intent://scan",
    "https://user:pass@plane.example.com/secret",
    "//evil.example/path",
    "not a url",
    "",
  ]) {
    assert.equal(normalizeLinkUrl(value, deploy.origin, deploy.slug), null);
    assert.equal(safeOpenUrl(value), null);
  }
  assert.equal(normalizeLinkUrl("example.com/docs", deploy.origin, deploy.slug), "https://example.com/docs");
  assert.equal(safeOpenUrl("http://docs.example.com/a"), "http://docs.example.com/a");
});

test("duplicate detection treats slug and short page URLs as the same link", () => {
  const stored = pageWebUrl(deploy.origin, deploy.slug, project, page);
  const short = deploy.origin + "/projects/" + project + "/pages/" + page + "/";
  assert.equal(sameLinkUrl(stored, short, deploy), true);
  assert.equal(duplicateLink([{ url: stored }], short, deploy), true);
  assert.equal(duplicateLink([{ url: stored }], "https://example.com", deploy), false);
  assert.equal(alreadyLinkedMessage("URL already exists for this Issue"), true);
  assert.equal(alreadyLinkedMessage("Invalid URL format."), false);
});

test("saved links prefer a distinct title and clip long titles", () => {
  assert.equal(linkLabel({ title: "Spec", url: "https://example.com" }), "Spec");
  assert.equal(linkLabel({ title: "https://example.com", url: "https://example.com" }), "https://example.com");
  assert.equal(linkLabel({ title: "", url: "https://example.com", metadata: { title: "Docs" } }), "Docs");
  assert.equal(clipTitle("  " + "a".repeat(300)).length, 255);
  assert.deepEqual(asIssueLinks([{ id: page, url: "https://example.com", title: "A" }, { id: "nope" }]), [
    { id: page, url: "https://example.com", title: "A" },
  ]);
});

test("page picker skips private pages, folders and archives", async () => {
  assert.equal(attachablePage({ id: page, name: "Notes", node_type: "page" }), true);
  assert.equal(attachablePage({ id: folder, name: "Folder", node_type: "folder" }), false);
  assert.equal(attachablePage({ id: page, name: "Old", archived_at: "2026-01-01" }), false);
  assert.equal(attachablePage({ id: page, name: "Private", access: 1 }), false);
});
