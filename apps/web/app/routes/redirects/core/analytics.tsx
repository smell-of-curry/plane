/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { publicWorkspacePath, SLUG_REGEX, workspaceParams } from "@plane/utils";

import { redirect } from "react-router";
import type { Route } from "./+types/analytics";

export const clientLoader = ({ params }: Route.ClientLoaderArgs) => {
  const { workspaceSlug } = workspaceParams(params);
  // a decoded %2F in the slug would make the target "//host", an off-site redirect
  if (!SLUG_REGEX.test(workspaceSlug)) throw redirect("/");
  throw redirect(publicWorkspacePath(`/${workspaceSlug}/analytics/overview/`));
};

export default function Analytics() {
  return null;
}
