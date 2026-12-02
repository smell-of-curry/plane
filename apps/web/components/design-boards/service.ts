/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { API_BASE_URL } from "@plane/constants";
import { EFileAssetType } from "@plane/types";
import { APIService } from "@/services/api.service";
import { FileService } from "@/services/file.service";

export type Point = [number, number];
export type Rect = { x: number; y: number; width: number; height: number };
export type ItemKind = "note" | "image" | "drawing" | "board" | "comment";
export type ItemInput = Rect & {
  kind: ItemKind;
  text?: string;
  color?: string;
  asset_id?: string;
  target_board_id?: string;
  points?: Point[];
};
export type BoardItem = ItemInput & {
  id: string;
  author_name: string;
  created_by: string | null;
  updated_at: string;
  asset_url?: string;
};
export type Board = { id: string; name: string; created_by: string | null; updated_at: string };
export type BoardDetail = Board & { items: BoardItem[] };

class BoardService extends APIService {
  files = new FileService();

  listPath(slug: string, project: string) {
    return `/api/workspaces/${encodeURIComponent(slug)}/projects/${encodeURIComponent(project)}/boards/`;
  }
  async list(path: string): Promise<Board[]> {
    return (await this.get(path)).data;
  }
  async detail(path: string): Promise<BoardDetail> {
    return (await this.get(path)).data;
  }
  async create(path: string, name: string): Promise<Board> {
    return (await this.post(path, { name })).data;
  }
  async deleteBoard(path: string) {
    await this.delete(path);
  }
  async rename(path: string, name: string) {
    await this.patch(path, { name });
  }
  async add(path: string, item: ItemInput): Promise<BoardItem> {
    return (await this.post(`${path}items/`, item)).data;
  }
  async edit(
    path: string,
    id: string,
    change: Partial<ItemInput> & { expected_updated_at?: string }
  ): Promise<BoardItem> {
    return (await this.patch(`${path}items/${id}/`, change)).data;
  }
  async remove(path: string, id: string) {
    await this.delete(`${path}items/${id}/`);
  }
  upload(slug: string, project: string, board: string, file: File) {
    return this.files.uploadProjectAsset(
      slug,
      project,
      {
        entity_type: EFileAssetType.BOARD_IMAGE,
        entity_identifier: board,
      },
      file
    );
  }
}

export const boardService = new BoardService(API_BASE_URL);
