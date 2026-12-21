/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { publicWorkspacePath, SLUG_REGEX, workspaceParams } from "@plane/utils";

import { redirect } from "react-router";
import { validate as uuidValidate } from "uuid";
import type { Route } from "./+types/inbox";

export const clientLoader = ({ params }: Route.ClientLoaderArgs) => {
  const { workspaceSlug, projectId } = workspaceParams(params);
  // a decoded %2F in the slug would make the target "//host", an off-site redirect
  if (!SLUG_REGEX.test(workspaceSlug) || !uuidValidate(projectId)) throw redirect("/");
  throw redirect(publicWorkspacePath(`/${workspaceSlug}/projects/${projectId}/intake/`));
};

export default function Inbox() {
  return null;
}
