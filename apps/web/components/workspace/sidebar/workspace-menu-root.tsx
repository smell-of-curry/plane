/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useState, useEffect } from "react";
import { observer } from "mobx-react";
import Link from "next/link";
// icons
import { ChevronDownOutline, LogOutOutline, MailsOutline, PlusCircleOutline } from "@makeplane/propel/icons";
// plane imports
import { Icon } from "@makeplane/propel/components/icon";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@makeplane/propel/components/menu";
import { ScrollArea } from "@makeplane/propel/components/scroll-area";
import { WorkspaceAvatar } from "@makeplane/propel/components/workspace-avatar";
import { useTranslation } from "@plane/i18n";
import { setToast } from "@plane/blocks/toast";
import type { IWorkspace } from "@plane/types";
import { Loader } from "@plane/blocks/skeleton";
import { orderWorkspacesList, getFileURL, singleWorkspaceSlug } from "@plane/utils";
// helpers
import { Tooltip } from "@makeplane/propel/components/tooltip";
// hooks
import { useAppTheme } from "@/hooks/store/use-app-theme";
import { useWorkspace } from "@/hooks/store/use-workspace";
import { useUser, useUserProfile } from "@/hooks/store/user";
import { useInstance } from "@/hooks/store/use-instance";
// components
import SidebarDropdownItem from "./dropdown-item";

export const WorkspaceMenuRoot = observer(function WorkspaceMenuRoot() {
  // store hooks
  const { toggleSidebar, toggleAnySidebarDropdown } = useAppTheme();
  const { config } = useInstance();
  const { signOut } = useUser();
  const { updateUserProfile } = useUserProfile();
  const { currentWorkspace: activeWorkspace, workspaces } = useWorkspace();
  // derived values
  const isWorkspaceCreationDisabled = config?.is_workspace_creation_disabled ?? false;
  // translation
  const { t } = useTranslation();
  // local state
  const [isWorkspaceMenuOpen, setIsWorkspaceMenuOpen] = useState(false);

  const handleWorkspaceNavigation = (workspace: IWorkspace) => updateUserProfile({ last_workspace_id: workspace?.id });

  const handleSignOut = async () => {
    await signOut().catch(() =>
      setToast({
        type: "error",
        title: t("auth.sign_out.toast.error.title"),
        message: t("auth.sign_out.toast.error.message"),
      })
    );
  };

  const handleClose = () => setIsWorkspaceMenuOpen(false);

  const handleItemClick = () => {
    if (window.innerWidth < 768) {
      toggleSidebar(true);
    }
  };
  const workspacesList = orderWorkspacesList(Object.values(workspaces ?? {}));

  // Toggle sidebar dropdown state when either menu is open
  useEffect(() => {
    toggleAnySidebarDropdown(isWorkspaceMenuOpen);
  }, [isWorkspaceMenuOpen, toggleAnySidebarDropdown]);

  return (
    <div className="flex min-w-0">
      <Menu open={isWorkspaceMenuOpen} onOpenChange={setIsWorkspaceMenuOpen}>
        <Tooltip label={activeWorkspace?.name ?? t("common.workspace")} side="top">
          <MenuTrigger
            render={
              <button
                type="button"
                className="flex h-8 items-center gap-1 rounded-sm px-1 hover:bg-layer-1 focus-visible:ring-2 focus-visible:ring-accent-strong data-popup-open:bg-layer-1"
                aria-label={t("aria_labels.projects_sidebar.open_workspace_switcher")}
              >
                <WorkspaceAvatar
                  size="sm"
                  src={getFileURL(activeWorkspace?.logo_url ?? "")}
                  alt={activeWorkspace?.name}
                />
                <ChevronDownOutline className="size-3 text-tertiary" />
              </button>
            }
          />
        </Tooltip>
        <MenuContent side="top" align="start" data-workspace-switcher-menu>
          {workspacesList ? (
            <ScrollArea orientation="vertical" size="sm" visibility="always">
              <div className="flex w-[312px] max-w-full flex-col items-start justify-start">
                {(activeWorkspace
                  ? [activeWorkspace, ...workspacesList.filter((workspace) => workspace.id !== activeWorkspace?.id)]
                  : workspacesList
                ).map((workspace) => (
                  <SidebarDropdownItem
                    key={workspace.id}
                    workspace={workspace}
                    activeWorkspace={activeWorkspace}
                    handleItemClick={handleItemClick}
                    handleWorkspaceNavigation={handleWorkspaceNavigation}
                    handleClose={handleClose}
                  />
                ))}
              </div>
            </ScrollArea>
          ) : (
            <div className="w-full">
              <Loader className="space-y-2">
                <Loader.Item height="30px" />
                <Loader.Item height="30px" />
              </Loader>
            </div>
          )}
          <div className="shrink-0">
            <MenuSeparator />
            {!singleWorkspaceSlug && (
              <>
                {!isWorkspaceCreationDisabled && (
                  <MenuItem
                    icon={<Icon icon={PlusCircleOutline} />}
                    label={t("create_workspace")}
                    render={<Link href="/create-workspace" className="min-h-8" />}
                  />
                )}
                <MenuItem
                  icon={<Icon icon={MailsOutline} />}
                  label={t("workspace_invites")}
                  render={<Link href="/invitations" className="min-h-8" />}
                  onClick={handleItemClick}
                />
                <MenuSeparator />
              </>
            )}
            <MenuItem
              variant="danger"
              render={<div className="min-h-8" />}
              icon={<Icon icon={LogOutOutline} />}
              label={t("sign_out")}
              onClick={() => void handleSignOut()}
            />
          </div>
        </MenuContent>
      </Menu>
    </div>
  );
});
