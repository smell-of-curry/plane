/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { isId, issueRoute } from "./logic.ts";

export type LinkDeploy = { origin: string; slug: string };
export type IssueLink = { id: string; title: string | null; url: string; metadata?: { title?: string } };
export type ProjectPage = {
  id: string;
  name: string;
  node_type?: string;
  archived_at?: string | null;
  parent?: string | null;
  access?: number;
  is_locked?: boolean;
  updated_at?: string;
};

const TITLE_MAX = 255;
const URL_MAX = 2048;
export const issueLinksPath = (slug: string, project: string, issue: string) =>
  "/api/workspaces/" +
  encodeURIComponent(slug) +
  "/projects/" +
  encodeURIComponent(project) +
  "/issues/" +
  encodeURIComponent(issue) +
  "/issue-links/";

export const projectPagesPath = (slug: string, project: string, parent?: string) =>
  "/api/workspaces/" +
  encodeURIComponent(slug) +
  "/projects/" +
  encodeURIComponent(project) +
  "/pages/" +
  (parent ? "?parent=" + encodeURIComponent(parent) : "");

export function pageRoute(project: string, page: string) {
  return isId(project) && isId(page) ? "/page?project=" + project + "&page=" + page : null;
}

export function pageWebUrl(origin: string, slug: string, project: string, page: string) {
  if (!isId(project) || !isId(page) || !slug) return null;
  return origin.replace(/\/$/, "") + "/projects/" + project + "/pages/" + page + "/";
}

export function clipTitle(value: string) {
  return value.trim().slice(0, TITLE_MAX);
}

export function linkLabel(link: Pick<IssueLink, "title" | "url" | "metadata">) {
  const title = link.title?.trim();
  if (title && title !== link.url) return title;
  const crawled = link.metadata?.title?.trim();
  if (crawled && crawled !== link.url) return crawled;
  return link.url;
}

export function alreadyLinkedMessage(message: string) {
  return /already exists/i.test(message);
}

function hostLike(value: string) {
  return /^(?:localhost|(?:[a-z0-9-]+\.)+[a-z]{2,}|\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-f:]+\])(?::\d+)?(?:[/?#].*)?$/i.test(
    value
  );
}

export function normalizeLinkUrl(input: string, origin: string, slug: string) {
  const raw = input.trim();
  if (!raw || raw.length > URL_MAX || /[\s<>]/.test(raw) || raw.startsWith("//")) return null;
  let candidate = raw;
  if (candidate.startsWith("/")) candidate = origin.replace(/\/$/, "") + candidate;
  else if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(candidate)) {
    if (!hostLike(candidate)) return null;
    candidate = "https://" + candidate;
  }
  try {
    const url = new URL(candidate);
    if (url.username || url.password) return null;
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (!url.hostname) return null;
    return url.href;
  } catch {
    return null;
  }
}

export function safeOpenUrl(input: string) {
  try {
    const url = new URL(input);
    if (url.username || url.password) return null;
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.href;
  } catch {
    return null;
  }
}

function workspaceParts(href: string, deploy: LinkDeploy) {
  try {
    const url = new URL(href, deploy.origin);
    if (url.origin !== deploy.origin || url.username || url.password) return null;
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts[0] === deploy.slug) parts.shift();
    else if (parts[0] !== "projects" && parts[0] !== "browse" && parts[0] !== "people") return null;
    return { url, parts };
  } catch {
    return null;
  }
}

export function pageFromUrl(href: string, deploy: LinkDeploy) {
  const parsed = workspaceParts(href, deploy);
  if (!parsed) return null;
  const { parts } = parsed;
  if (parts[0] === "projects" && isId(parts[1]) && parts[2] === "pages" && isId(parts[3]))
    return { project: parts[1], page: parts[3] };
  return null;
}

export function nativeLinkRoute(href: string, deploy: LinkDeploy) {
  const page = pageFromUrl(href, deploy);
  if (page) return pageRoute(page.project, page.page);
  const parsed = workspaceParts(href, deploy);
  if (!parsed) return null;
  const { url, parts } = parsed;
  if (parts[0] === "projects" && isId(parts[1]) && parts[2] === "issues" && isId(parts[3]))
    return issueRoute(parts[1], parts[3], url.hash === "#qa");
  return null;
}

function stripSlash(value: string) {
  return value.endsWith("/") && value.length > "https://x".length ? value.slice(0, -1) : value;
}

export function sameLinkUrl(left: string, right: string, deploy: LinkDeploy) {
  const a = normalizeLinkUrl(left, deploy.origin, deploy.slug) || safeOpenUrl(left);
  const b = normalizeLinkUrl(right, deploy.origin, deploy.slug) || safeOpenUrl(right);
  if (!a || !b) return false;
  const pageA = pageFromUrl(a, deploy);
  const pageB = pageFromUrl(b, deploy);
  if (pageA && pageB) return pageA.project === pageB.project && pageA.page === pageB.page;
  return stripSlash(a) === stripSlash(b);
}

export function duplicateLink(links: Pick<IssueLink, "url">[], url: string, deploy: LinkDeploy) {
  return links.some((link) => sameLinkUrl(link.url, url, deploy));
}

export function attachablePage(page: ProjectPage) {
  return isId(page.id) && page.node_type !== "folder" && !page.archived_at && !page.access;
}

export function asIssueLinks(value: unknown): IssueLink[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (row): row is IssueLink =>
      !!row && typeof row === "object" && isId((row as IssueLink).id) && typeof (row as IssueLink).url === "string"
  );
}

export function asProjectPages(value: unknown): ProjectPage[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (row): row is ProjectPage =>
      !!row && typeof row === "object" && isId((row as ProjectPage).id) && typeof (row as ProjectPage).name === "string"
  );
}
