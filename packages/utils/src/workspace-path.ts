/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

/** The slug still identifies the workspace to Plane. Only browser routes can omit it. */
export const singleWorkspaceSlug = process.env.VITE_SINGLE_WORKSPACE_SLUG?.trim() || "";

const paths = new Set([
  "active-cycles",
  "analytics",
  "browse",
  "drafts",
  "home",
  "mobile-apps",
  "notifications",
  "people",
  "profile",
  "projects",
  "recently-deleted",
  "settings",
  "stickies",
  "workspace-views",
]);

export function workspacePath(pathname: string): boolean {
  const [, section, subsection] = pathname.split("/");
  return Boolean(section && paths.has(section) && !(section === "settings" && subsection === "profile"));
}

/** Only shorten the exact configured workspace's web paths. Never rewrite external links or APIs. */
export function publicWorkspacePath(pathname: string, slug = singleWorkspaceSlug): string {
  if (!slug) return pathname;
  const prefix = "/" + slug;
  if (pathname === prefix || pathname === prefix + "/") return "/home/";
  if (!pathname.startsWith(prefix + "/")) return pathname;
  const suffix = pathname.slice(prefix.length);
  return workspacePath(suffix) ? suffix : pathname;
}

export function publicWorkspaceUrl(
  value: string,
  origin = typeof window === "undefined" ? "" : window.location.origin,
  slug = singleWorkspaceSlug
): string {
  if (!slug || !origin || (!value.startsWith("/") && !value.startsWith(origin + "/"))) return value;
  try {
    const url = new URL(value, origin);
    if (url.origin !== origin || url.username || url.password || value.startsWith("//")) return value;
    const path = publicWorkspacePath(url.pathname, slug);
    if (path === url.pathname) return value;
    return (value.startsWith("/") ? "" : origin) + path + url.search + url.hash;
  } catch {
    return value;
  }
}

/** Existing active-tab comparisons operate on workspace-scoped paths. */
export function scopedWorkspacePath(pathname: string, slug = singleWorkspaceSlug): string {
  if (!slug || !workspacePath(pathname)) return pathname;
  return "/" + slug + (/^\/home\/?$/.test(pathname) ? "/" : pathname);
}

/** Use only inside a workspace route. Standalone account and auth routes have no workspace. */
export function workspaceParams<P extends object>(params: P) {
  const supplied = "workspaceSlug" in params && typeof params.workspaceSlug === "string" ? params.workspaceSlug : "";
  return { ...params, workspaceSlug: supplied || singleWorkspaceSlug };
}
