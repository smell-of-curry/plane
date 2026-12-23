/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { observer } from "mobx-react";
import { EUserPermissionsLevel } from "@plane/constants";
import { useTranslation } from "@plane/i18n";
import { EUserProjectRoles } from "@plane/types";
import { workspaceParams } from "@plane/utils";
import { AppHeader } from "@/components/core/app-header";
import { ProjectBoards } from "@/components/design-boards/project-boards";
import styles from "@/components/design-boards/board.css?url";
import { DetailedEmptyState } from "@/components/empty-state/detailed-empty-state-root";
import { useProject } from "@/hooks/store/use-project";
import { useUserPermissions } from "@/hooks/store/user";
import { useAppRouter } from "@/hooks/use-app-router";
import type { Route } from "./+types/page";

export const links: Route.LinksFunction = () => [{ rel: "stylesheet", href: styles }];

function BoardsPage({ params }: Route.ComponentProps) {
  const { workspaceSlug } = workspaceParams(params);
  const router = useAppRouter();
  const { t } = useTranslation();
  const { getProjectById } = useProject();
  const { allowPermissions } = useUserPermissions();

  // Checked before ProjectBoards mounts, so a disabled project never requests board data.
  if (getProjectById(params.projectId)?.board_view === false)
    return (
      <>
        <AppHeader header={null} />
        <div className="flex h-full w-full items-center justify-center">
          <DetailedEmptyState
            title={t("project_settings.features.board.disabled_title")}
            description={t("project_settings.features.board.description")}
            primaryButton={{
              text: t("disabled_project.empty_state.page.primary_button.text"),
              onClick: () => {
                router.push(`/${workspaceSlug}/settings/projects/${params.projectId}/features/board`);
              },
              disabled: !allowPermissions([EUserProjectRoles.ADMIN], EUserPermissionsLevel.PROJECT),
            }}
          />
        </div>
      </>
    );

  return (
    <ProjectBoards
      key={`${params.projectId}/${params.boardId ?? ""}`}
      slug={workspaceSlug}
      project={params.projectId}
      id={params.boardId}
    />
  );
}

export default observer(BoardsPage);
