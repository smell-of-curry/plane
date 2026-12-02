/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useState } from "react";
import { observer } from "mobx-react";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import {
  DownloadOutline as Download,
  FolderOutline as Folder,
  CreateFolderOutline as FolderPlus,
} from "@makeplane/propel/icons";
// constants
import { EPageAccess } from "@plane/constants";
// plane types
import { Button } from "@makeplane/propel/components/button";
import { PagesOutline } from "@makeplane/propel/icons";
import { setToast } from "@plane/blocks/toast";
import type { TPage } from "@plane/types";
// plane ui
import { Breadcrumbs } from "@plane/blocks/breadcrumb";
import { Header } from "@plane/blocks/layout";
import { getPageName } from "@plane/utils";
// helpers
import { BreadcrumbLink } from "@/components/common/breadcrumb-link";
import { downloadFolderAsText } from "@/components/pages/download-page-text";
import { FolderNameModal } from "@/components/pages/modals/folder-name-modal";
// hooks
import { useProject } from "@/hooks/store/use-project";
// plane web imports
import { CommonProjectBreadcrumbs } from "@/components/breadcrumbs/common";
import { useProjectCrumbProps } from "@/components/breadcrumbs/use-project-crumb-props";
import { EPageStoreType, usePageStore } from "@/hooks/store";

export const PagesListHeader = observer(function PagesListHeader() {
  // states
  const [isCreatingPage, setIsCreatingPage] = useState(false);
  const [isCreatingFolder, setIsCreatingFolder] = useState(false);
  const [folderModalOpen, setFolderModalOpen] = useState(false);
  const [isDownloadingFolder, setIsDownloadingFolder] = useState(false);
  // router
  const router = useRouter();
  const { workspaceSlug, projectId } = useParams();
  const projectCrumb = useProjectCrumbProps(workspaceSlug?.toString(), projectId?.toString());
  const searchParams = useSearchParams();
  const pageType = searchParams.get("type") || "public";
  const folderId = searchParams.get("folder");
  // store hooks
  const { currentProjectDetails, loader } = useProject();
  const { canCurrentUserCreatePage, createPage, createFolder, getFolderBreadcrumbs } = usePageStore(
    EPageStoreType.PROJECT
  );
  const folderCrumbs = getFolderBreadcrumbs(folderId);

  const pagesHref = (() => {
    const params = new URLSearchParams();
    params.set("type", pageType);
    return `/${workspaceSlug}/projects/${currentProjectDetails?.id}/pages?${params.toString()}`;
  })();

  const folderHref = (id: string) => {
    const params = new URLSearchParams();
    params.set("type", pageType);
    params.set("folder", id);
    return `/${workspaceSlug}/projects/${currentProjectDetails?.id}/pages?${params.toString()}`;
  };

  // handle page create
  const handleCreatePage = async () => {
    setIsCreatingPage(true);

    const payload: Partial<TPage> = {
      access: pageType === "private" ? EPageAccess.PRIVATE : EPageAccess.PUBLIC,
      parent: folderId,
      node_type: "page",
    };

    await createPage(payload)
      // oxlint-disable-next-line promise/always-return
      .then((res) => {
        const pageId = `/${workspaceSlug}/projects/${currentProjectDetails?.id}/pages/${res?.id}`;
        router.push(pageId);
        return;
      })
      .catch((err) => {
        setToast({
          type: "error",
          title: "Error!",
          message: err?.error || err?.data?.error || "Page could not be created. Please try again.",
        });
      })
      .finally(() => setIsCreatingPage(false));
  };

  const handleCreateFolder = async (name: string) => {
    setIsCreatingFolder(true);
    await createFolder({
      name: name.trim(),
      access: pageType === "private" ? EPageAccess.PRIVATE : EPageAccess.PUBLIC,
      parent: folderId,
    })
      .then(() => {
        setToast({
          type: "success",
          title: "Success!",
          message: "Folder created.",
        });
        return;
      })
      .catch((err) => {
        setToast({
          type: "error",
          title: "Error!",
          message: err?.error || err?.data?.error || "Folder could not be created. Please try again.",
        });
      })
      .finally(() => setIsCreatingFolder(false));
  };

  return (
    <Header>
      <FolderNameModal
        isOpen={folderModalOpen}
        onClose={() => setFolderModalOpen(false)}
        onSubmit={handleCreateFolder}
        title="Create folder"
        submitLabel="Create"
        submittingLabel="Creating"
      />
      <Header.LeftItem>
        <Breadcrumbs isLoading={loader === "init-loader"}>
          <CommonProjectBreadcrumbs
            workspaceSlug={workspaceSlug?.toString()}
            projectId={projectId?.toString()}
            {...projectCrumb}
          />
          <Breadcrumbs.Item
            component={
              <BreadcrumbLink
                label="Pages"
                href={pagesHref}
                icon={<PagesOutline className="h-4 w-4 text-tertiary" />}
                isLast={!folderCrumbs.length}
              />
            }
            isLast={!folderCrumbs.length}
          />
          {folderCrumbs.map((crumb, index) => (
            <Breadcrumbs.Item
              key={crumb.id}
              component={
                <BreadcrumbLink
                  label={getPageName(crumb.name)}
                  href={crumb.id ? folderHref(crumb.id) : pagesHref}
                  icon={<Folder className="h-4 w-4 text-tertiary" />}
                  isLast={index === folderCrumbs.length - 1}
                />
              }
              isLast={index === folderCrumbs.length - 1}
            />
          ))}
        </Breadcrumbs>
      </Header.LeftItem>
      {(folderId || (canCurrentUserCreatePage && pageType !== "archived")) && (
        <Header.RightItem>
          {folderId && (
            <Button
              stretch="auto"
              variant="secondary"
              size="lg"
              loading={isDownloadingFolder}
              onClick={() => {
                setIsDownloadingFolder(true);
                void downloadFolderAsText({
                  workspaceSlug: workspaceSlug?.toString() ?? "",
                  projectId: projectId?.toString() ?? "",
                  folderId,
                  folderName: folderCrumbs.at(-1)?.name || "folder",
                }).finally(() => setIsDownloadingFolder(false));
              }}
              label="Download folder"
              icon={<Download className="h-4 w-4" />}
            />
          )}
          {canCurrentUserCreatePage && pageType !== "archived" && (
            <>
              <Button
                stretch="auto"
                variant="secondary"
                size="lg"
                onClick={() => setFolderModalOpen(true)}
                loading={isCreatingFolder}
                label={isCreatingFolder ? "Adding" : "Add folder"}
                icon={<FolderPlus className="h-4 w-4" />}
              />
              <Button
                stretch="auto"
                variant="primary"
                size="lg"
                onClick={handleCreatePage}
                loading={isCreatingPage}
                label={isCreatingPage ? "Adding" : "Add page"}
              />
            </>
          )}
        </Header.RightItem>
      )}
    </Header>
  );
});
