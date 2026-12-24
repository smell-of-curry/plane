/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { lazy, Suspense, useMemo, useState } from "react";
import { observer } from "mobx-react";
import { useParams } from "next/navigation";
// hooks
import { useCommandPalette } from "@/hooks/store/use-command-palette";
import { useIssueDetail } from "@/hooks/store/use-issue-detail";
import { usePowerK } from "@/hooks/store/use-power-k";
import { useUser } from "@/hooks/store/user";
import { useAppRouter } from "@/hooks/use-app-router";
// local imports
import { useProjectsAppPowerKCommands } from "./config/commands";
import type { TPowerKCommandConfig, TPowerKContext } from "./core/types";
import { GlobalShortcutsProvider } from "./global-shortcuts";

const WorkspaceLevelModals = lazy(function WorkspaceLevelModals() {
  return import("@/components/modals/workspace-level").then((module) => ({
    default: module.WorkspaceLevelModals,
  }));
});

const ProjectLevelModals = lazy(function ProjectLevelModals() {
  return import("@/components/modals/project-level").then((module) => ({
    default: module.ProjectLevelModals,
  }));
});

const WorkItemLevelModals = lazy(function WorkItemLevelModals() {
  return import("@/components/modals/work-item-level").then((module) => ({
    default: module.WorkItemLevelModals,
  }));
});

const ProjectsAppPowerKModal = lazy(function ProjectsAppPowerKModal() {
  return Promise.all([import("./ui/modal/wrapper"), import("./ui/modal/commands-list")]).then(
    ([wrapperModule, commandsListModule]) => {
      const { ProjectsAppPowerKModalWrapper } = wrapperModule;
      const { ProjectsAppPowerKCommandsList } = commandsListModule;
      return {
        default: function ProjectsAppPowerKModal(props: {
          context: TPowerKContext;
          isOpen: boolean;
          onClose: () => void;
        }) {
          return (
            <ProjectsAppPowerKModalWrapper
              commandsListComponent={ProjectsAppPowerKCommandsList}
              context={props.context}
              isOpen={props.isOpen}
              onClose={props.onClose}
            />
          );
        },
      };
    }
  );
});

// Keep the tree mounted after first open so dialog close animation still runs.
function useHasBeenActive(active: boolean) {
  const [hasBeenActive, setHasBeenActive] = useState(active);
  if (active && !hasBeenActive) setHasBeenActive(true);
  return hasBeenActive || active;
}

/**
 * Projects App PowerK provider
 */
export const ProjectsAppPowerKProvider = observer(function ProjectsAppPowerKProvider() {
  // router
  const router = useAppRouter();
  const params = useParams();
  const { workspaceSlug, projectId: routerProjectId, workItem: workItemIdentifier } = params;
  // states
  const [activeCommand, setActiveCommand] = useState<TPowerKCommandConfig | null>(null);
  const [shouldShowContextBasedActions, setShouldShowContextBasedActions] = useState(true);
  // store hooks
  const { activeContext, isPowerKModalOpen, togglePowerKModal, setActivePage } = usePowerK();
  const { data: currentUser } = useUser();
  const {
    isCreateProjectModalOpen,
    isCreateCycleModalOpen,
    isCreateModuleModalOpen,
    isCreateViewModalOpen,
    createPageModal,
    isCreateIssueModalOpen,
    isDeleteIssueModalOpen,
    isBulkDeleteIssueModalOpen,
  } = useCommandPalette();
  // derived values
  const {
    issue: { getIssueById, getIssueIdByIdentifier },
  } = useIssueDetail();
  // derived values
  const workItemId = workItemIdentifier ? getIssueIdByIdentifier(workItemIdentifier.toString()) : undefined;
  const workItemDetails = workItemId ? getIssueById(workItemId) : undefined;
  const projectId: string | string[] | undefined | null = routerProjectId ?? workItemDetails?.project_id;
  const commands = useProjectsAppPowerKCommands();
  const mountWorkspaceModals = useHasBeenActive(Boolean(workspaceSlug) && isCreateProjectModalOpen);
  const mountProjectModals = useHasBeenActive(
    Boolean(workspaceSlug && projectId) &&
      (isCreateCycleModalOpen || isCreateModuleModalOpen || isCreateViewModalOpen || createPageModal.isOpen)
  );
  const mountWorkItemModals = useHasBeenActive(
    isCreateIssueModalOpen || isDeleteIssueModalOpen || isBulkDeleteIssueModalOpen
  );
  const mountPowerKModal = useHasBeenActive(isPowerKModalOpen);
  // Build command context from props and store
  const context: TPowerKContext = useMemo(
    () => ({
      currentUserId: currentUser?.id,
      activeCommand,
      activeContext,
      shouldShowContextBasedActions,
      setShouldShowContextBasedActions,
      params: {
        ...params,
        projectId,
      },
      router,
      closePalette: () => togglePowerKModal(false),
      setActiveCommand,
      setActivePage,
    }),
    [
      currentUser?.id,
      activeCommand,
      activeContext,
      shouldShowContextBasedActions,
      params,
      projectId,
      router,
      togglePowerKModal,
      setActivePage,
    ]
  );

  return (
    <>
      <GlobalShortcutsProvider context={context} commands={commands} />
      {mountWorkspaceModals && workspaceSlug && (
        <Suspense fallback={null}>
          <WorkspaceLevelModals workspaceSlug={workspaceSlug.toString()} />
        </Suspense>
      )}
      {mountProjectModals && workspaceSlug && projectId && (
        <Suspense fallback={null}>
          <ProjectLevelModals workspaceSlug={workspaceSlug.toString()} projectId={projectId.toString()} />
        </Suspense>
      )}
      {mountWorkItemModals && (
        <Suspense fallback={null}>
          <WorkItemLevelModals workItemIdentifier={workItemIdentifier?.toString()} />
        </Suspense>
      )}
      {mountPowerKModal && (
        <Suspense fallback={null}>
          <ProjectsAppPowerKModal
            context={context}
            isOpen={isPowerKModalOpen}
            onClose={() => togglePowerKModal(false)}
          />
        </Suspense>
      )}
    </>
  );
});
