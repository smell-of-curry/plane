/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */
import { useState } from "react";
import { observer } from "mobx-react";
import { Link, useNavigate } from "@/app/compat/workspace-router";
import useSWR from "swr";
import { Button } from "@makeplane/propel/components/button";
import { GridOutline, ArrowNarrowRightOutline, DeleteOutline, EditOutline } from "@makeplane/propel/icons";
import { EUserPermissions, EUserPermissionsLevel } from "@plane/constants";
import { TypeToConfirmDialog } from "@plane/blocks/dialog";
import { setToast } from "@plane/blocks/toast";
import { AppHeader } from "@/components/core/app-header";
import { useUser, useUserPermissions } from "@/hooks/store/user";
import { useProject } from "@/hooks/store/use-project";
import { boardService } from "./service";
import type { BoardForm } from "./board-dialog";
import { BoardDialog, errorMessage } from "./board-dialog";
import { BoardCanvas } from "./board-canvas";

export const ProjectBoards = observer(function ProjectBoards({
  slug,
  project,
  id,
}: {
  slug: string;
  project: string;
  id?: string;
}) {
  const navigate = useNavigate();
  const base = `/${slug}/projects/${project}/boards`;
  const listPath = boardService.listPath(slug, project);
  const detailPath = id ? `${listPath}${id}/` : null;
  const {
    data: boards,
    error: listError,
    mutate: refreshList,
  } = useSWR(listPath, (url) => boardService.list(url), { refreshInterval: 15000 });
  const {
    data: board,
    error: detailError,
    mutate: refreshBoard,
  } = useSWR(detailPath, (url) => boardService.detail(url), { refreshInterval: 5000 });
  const { allowPermissions } = useUserPermissions();
  const { data: user } = useUser();
  const { getPartialProjectById } = useProject();
  const canEdit = allowPermissions(
    [EUserPermissions.ADMIN, EUserPermissions.MEMBER],
    EUserPermissionsLevel.PROJECT,
    slug,
    project
  );
  const isAdmin = allowPermissions([EUserPermissions.ADMIN], EUserPermissionsLevel.PROJECT, slug, project);
  const [form, setForm] = useState<BoardForm | null>(null);

  const [deleting, setDeleting] = useState(false);
  const canDelete = canEdit && board && (isAdmin || user?.id === board.created_by);

  function create() {
    setForm({
      title: "New board",
      label: "Board name",
      action: "Create board",
      submit: async (name) => {
        const created = await boardService.create(listPath, name);
        await refreshList();
        void navigate(`${base}/${created.id}`);
      },
    });
  }

  function rename() {
    if (!board || !detailPath) return;
    setForm({
      title: "Rename board",
      label: "Board name",
      action: "Save",
      initial: board.name,
      submit: async (name) => {
        await boardService.rename(detailPath, name);
        await Promise.all([refreshList(), refreshBoard()]);
      },
    });
  }

  return (
    <>
      <AppHeader
        header={
          <div className="flex h-full min-w-0 items-center gap-2 px-3 text-13">
            <span className="hidden max-w-48 truncate text-secondary sm:inline">
              {getPartialProjectById(project)?.name}
            </span>
            <span className="hidden text-tertiary sm:inline" aria-hidden>
              /
            </span>
            <Link className="inline-flex shrink-0 items-center gap-1.5 hover:underline" to={base}>
              <GridOutline className="size-4" />
              Board
            </Link>
            {board && (
              <>
                <span className="text-tertiary" aria-hidden>
                  /
                </span>
                <h1 className="truncate font-medium">{board.name}</h1>
              </>
            )}
            {board && canEdit && (
              <button className="design-board-icon" title="Rename board" aria-label="Rename board" onClick={rename}>
                <EditOutline />
              </button>
            )}
            {canDelete && (
              <button
                className="design-board-icon ml-auto"
                title="Delete board"
                aria-label="Delete board"
                onClick={() => setDeleting(true)}
              >
                <DeleteOutline />
              </button>
            )}
            {!id && canEdit && (
              <div className="ml-auto">
                <Button stretch="auto" variant="primary" size="sm" label="New board" onClick={create} />
              </div>
            )}
          </div>
        }
      />
      {listError || detailError ? (
        <div className="p-6" role="alert">
          Could not open this board. Check your project access and try again.{" "}
          <button
            className="underline"
            onClick={() => {
              void refreshList();
              void refreshBoard();
            }}
          >
            Retry
          </button>
        </div>
      ) : !boards || (id && !board) ? (
        <div className="p-6 text-secondary" role="status">
          Loading boards…
        </div>
      ) : board && detailPath ? (
        <BoardCanvas
          key={board.id}
          board={board}
          boards={boards}
          base={base}
          path={detailPath}
          slug={slug}
          project={project}
          canEdit={canEdit}
          isAdmin={isAdmin}
          userId={user?.id}
          openForm={setForm}
          refreshList={async () => {
            await refreshList();
          }}
          refresh={async () => {
            await refreshBoard();
          }}
        />
      ) : (
        <div className="min-h-0 flex-1 overflow-auto px-5 py-8 sm:px-10">
          <div className="mx-auto max-w-5xl">
            <h1 className="text-2xl font-semibold tracking-tight">Design boards</h1>
            {boards.length ? (
              <div className="mt-6 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {boards.map((b) => (
                  <Link key={b.id} to={`${base}/${b.id}`} className="design-board-tile">
                    <div className="design-board-tile-icon">
                      <GridOutline />
                    </div>
                    <strong>{b.name}</strong>
                    <ArrowNarrowRightOutline className="ml-auto size-4 shrink-0 text-tertiary" />
                  </Link>
                ))}
              </div>
            ) : (
              <div className="design-board-empty-library">
                <div className="design-board-tile-icon">
                  <GridOutline />
                </div>
                <h2 className="text-lg mt-3 font-medium">No boards yet</h2>
                <p className="mt-1 text-secondary">Collect images, sketch ideas, and arrange notes together.</p>
                {canEdit && (
                  <div className="mt-4">
                    <Button stretch="auto" size="md" variant="secondary" label="Create a board" onClick={create} />
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
      {canDelete && detailPath && (
        <TypeToConfirmDialog
          isOpen={deleting}
          onClose={() => setDeleting(false)}
          title="Delete board"
          description={`This will remove “${board.name}”, its contents, and links to it from other boards.`}
          fields={[{ name: "confirmBoardName", label: "Type the board name to confirm", expectedValue: board.name }]}
          confirmLabel="Delete board"
          loadingLabel="Deleting…"
          onConfirm={async () => {
            try {
              await boardService.deleteBoard(detailPath);
              setDeleting(false);
              await refreshList();
              void navigate(base, { replace: true });
            } catch (cause) {
              setToast({
                type: "error",
                title: "Could not delete board",
                message: errorMessage(cause, "Please try again."),
              });
            }
          }}
        />
      )}
      {form && <BoardDialog form={form} close={() => setForm(null)} />}
    </>
  );
});
