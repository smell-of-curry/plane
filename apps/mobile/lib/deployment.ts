/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import Constants from "expo-constants";
import type { Deployment } from "./logic";

export const deployment = Constants.expoConfig?.extra?.plane as Deployment;
export const { origin, slug } = deployment;
const scheme = Constants.expoConfig?.scheme;
export const nativeScheme = (Array.isArray(scheme) ? scheme[0] : scheme) || "plane-workspace";
export const apiRoot = "/api/workspaces/" + slug + "/";
export const teamRoot = apiRoot + "team/";
export const projectRoot = (project: string) => apiRoot + "projects/" + encodeURIComponent(project) + "/";
export const itemRoot = (project: string, id: string) =>
  projectRoot(project) + "issues/" + encodeURIComponent(id) + "/";
