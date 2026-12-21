/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { workspaceParams } from "@plane/utils";
import { ProjectBoards } from "@/components/design-boards/project-boards";
import styles from "@/components/design-boards/board.css?url";
import type { Route } from "./+types/page";

export const links: Route.LinksFunction = () => [{ rel: "stylesheet", href: styles }];

export default function BoardsPage({ params }: Route.ComponentProps) {
  return (
    <ProjectBoards
      key={`${params.projectId}/${params.boardId ?? ""}`}
      slug={workspaceParams(params).workspaceSlug}
      project={params.projectId}
      id={params.boardId}
    />
  );
}
