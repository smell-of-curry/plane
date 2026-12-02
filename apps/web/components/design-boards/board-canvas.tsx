/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { Link } from "react-router";
import {
  AddOutline,
  ArrowNarrowRightOutline,
  ChatOutline,
  DeleteOutline,
  EditOutline,
  FullScreenOutline,
  GridOutline,
  ImageOutline,
  LinkOutline,
  MinusOutline,
  StickyNoteOutline,
} from "@makeplane/propel/icons";
import { Button } from "@makeplane/propel/components/button";
import { isAxiosError } from "axios";
import { getFileURL } from "@plane/utils";
import { boardService } from "./service";
import type { Board, BoardDetail, BoardItem, ItemInput, Point, Rect } from "./service";
import { fitItems, initialCamera, strokeBounds, worldPoint, zoomAt } from "./geometry";
import type { Camera } from "./geometry";
import type { BoardForm } from "./board-dialog";
import { errorMessage, noteColors } from "./board-dialog";

type Props = {
  board: BoardDetail;
  boards: Board[];
  base: string;
  path: string;
  slug: string;
  project: string;
  canEdit: boolean;
  isAdmin: boolean;
  userId?: string;
  openForm: (form: BoardForm) => void;
  refresh: () => Promise<void>;
  refreshList: () => Promise<void>;
};
type Gesture =
  | { type: "pan"; start: Point; camera: Camera }
  | { type: "move" | "resize"; start: Point; item: BoardItem; rect: Rect }
  | { type: "draw"; points: Point[] };

const glyphs = {
  note: StickyNoteOutline,
  image: ImageOutline,
  board: GridOutline,
  comment: ChatOutline,
  drawing: EditOutline,
};
const names = { note: "Note", image: "Image", board: "Board", comment: "Comment", drawing: "Drawing" };
const imageTypes = ["image/png", "image/jpeg", "image/webp", "image/gif"];
const ink = "#526ac5";

export function BoardCanvas({
  board,
  boards,
  base,
  path,
  slug,
  project,
  canEdit,
  isAdmin,
  userId,
  openForm,
  refresh,
  refreshList,
}: Props) {
  const viewport = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [camera, setCamera] = useState(initialCamera);
  const [drawing, setDrawing] = useState(false);
  const [selection, select] = useState<string | null>(null);
  const [gesture, setGesture] = useState<Gesture | null>(null);
  const activePointer = useRef<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [pendingRect, setPendingRect] = useState<{ id: string; rect: Rect } | null>(null);
  const selected = board.items.find((i) => i.id === selection);
  const initialItems = useRef(board.items);
  const titles = new Map(boards.map((b) => [b.id, b.name]));

  useLayoutEffect(() => {
    const el = viewport.current;
    if (el && initialItems.current.length) setCamera(fitItems(initialItems.current, el.clientWidth, el.clientHeight));
  }, []);

  useEffect(() => {
    const element = viewport.current;
    if (!element) return;
    function wheel(event: WheelEvent) {
      if (!element || activePointer.current !== null) return;
      event.preventDefault();
      const rect = element.getBoundingClientRect();
      const anchor: Point = [event.clientX - rect.left, event.clientY - rect.top];
      const unit =
        event.deltaMode === WheelEvent.DOM_DELTA_LINE
          ? 16
          : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
            ? element.clientHeight
            : 1;
      setCamera((c) =>
        event.ctrlKey || event.metaKey
          ? zoomAt(c, anchor, Math.exp(-0.008 * event.deltaY * unit))
          : {
              ...c,
              x: c.x - (event.shiftKey ? event.deltaY : event.deltaX) * unit,
              y: c.y - (event.shiftKey ? 0 : event.deltaY) * unit,
            }
      );
    }
    element.addEventListener("wheel", wheel, { passive: false });
    return () => element.removeEventListener("wheel", wheel);
  }, []);

  function choose(id: string | null) {
    select(id);
    setConfirmDelete(false);
  }

  function center(): Point {
    const el = viewport.current;
    return [Math.round((el?.clientWidth ?? 600) / 2), Math.round((el?.clientHeight ?? 400) / 2)];
  }

  function place(width: number, height: number): Rect {
    const [x, y] = worldPoint(center(), camera);
    const offset = (board.items.length % 5) * 12;
    return { x: Math.round(x - width / 2 + offset), y: Math.round(y - height / 2 + offset), width, height };
  }

  async function insert(item: ItemInput) {
    const created = await boardService.add(path, item);
    choose(created.id);
    setDrawing(false);
    await refresh();
  }

  async function perform(task: () => Promise<void>) {
    setError("");
    try {
      await task();
    } catch (cause) {
      setError(errorMessage(cause, "Your change could not be saved. Please try again."));
    }
  }

  function textForm(kind: "note" | "comment", item?: BoardItem) {
    const label = names[kind];
    openForm({
      title: item ? `Edit ${kind}` : `Add ${kind}`,
      label,
      action: item ? "Save" : `Add ${kind}`,
      multiline: true,
      colors: kind === "note",
      color: item?.color,
      initial: item?.text,
      submit: async (text, color) => {
        const data = kind === "note" ? { text, color } : { text };
        if (item) {
          try {
            await boardService.edit(path, item.id, { ...data, expected_updated_at: item.updated_at });
          } catch (cause) {
            if (isAxiosError(cause) && cause.response?.status === 409) await refresh();
            throw cause;
          }
          await refresh();
        } else await insert({ kind, ...place(240, kind === "note" ? 170 : 120), ...data });
      },
    });
  }

  function boardLink() {
    const others = boards.filter((b) => b.id !== board.id);
    let created: Board | undefined;
    openForm({
      title: "Link a board",
      label: others.length ? "Project board" : "New board name",
      action: others.length ? "Add link" : "Create linked board",
      choices: others.length ? others : undefined,
      submit: async (value, _color, newName) => {
        const name = others.length ? newName : value;
        let target = value;
        if (name) {
          if (created?.name !== name) created = await boardService.create(boardService.listPath(slug, project), name);
          target = created.id;
          await refreshList();
        }
        await insert({ kind: "board", target_board_id: target, ...place(235, 95) });
      },
    });
  }

  async function upload(file: File, at?: Point) {
    if (!imageTypes.includes(file.type)) {
      setError("Choose a PNG, JPEG, WebP, or GIF image.");
      return;
    }
    setBusy(true);
    setError("");
    let assetId: string | undefined;
    try {
      const asset = await boardService.upload(slug, project, board.id, file);
      assetId = asset.asset_id;
      const rect = place(300, 220);
      if (at) [rect.x, rect.y] = at;
      const item = await boardService.add(path, { kind: "image", text: file.name, asset_id: assetId, ...rect });
      choose(item.id);
      setDrawing(false);
      await refresh();
    } catch (cause) {
      setError(
        errorMessage(
          cause,
          assetId
            ? "Image uploaded, but it could not be placed on the board. Please try again."
            : "Upload failed. Check the image size and try again."
        )
      );
    } finally {
      setBusy(false);
    }
  }

  function point(clientX: number, clientY: number): Point {
    const rect = viewport.current!.getBoundingClientRect();
    return [clientX - rect.left, clientY - rect.top];
  }

  function start(event: ReactPointerEvent<HTMLDivElement>) {
    if (activePointer.current !== null || (event.button !== 0 && event.button !== 1)) return;
    const target = event.target as Element;
    if (target.closest("button,a,input,textarea")) return;
    const screen = point(event.clientX, event.clientY);
    const world = worldPoint(screen, camera);
    const card = target.closest<HTMLElement>("[data-item]");
    const id = card?.dataset.item;
    const item = board.items.find((i) => i.id === id);
    if (drawing && canEdit && event.button === 0) {
      setGesture({ type: "draw", points: [world] });
    } else if (item && event.button === 0) {
      choose(item.id);
      card?.focus({ preventScroll: true });
      if (!canEdit || pendingRect?.id === id) return;
      setGesture({ type: target.closest("[data-resize]") ? "resize" : "move", start: world, rect: item, item });
    } else {
      choose(null);
      setGesture({ type: "pan", start: screen, camera });
    }
    activePointer.current = event.pointerId;
    (card ?? event.currentTarget).setPointerCapture(event.pointerId);
    event.preventDefault();
  }

  function move(event: ReactPointerEvent<HTMLDivElement>) {
    if (activePointer.current !== event.pointerId || !gesture) return;
    const screen = point(event.clientX, event.clientY);
    const [x, y] = worldPoint(screen, camera);
    if (gesture.type === "pan") {
      setCamera({
        ...gesture.camera,
        x: gesture.camera.x + screen[0] - gesture.start[0],
        y: gesture.camera.y + screen[1] - gesture.start[1],
      });
    } else if (gesture.type === "draw") {
      const last = gesture.points[gesture.points.length - 1];
      if (gesture.points.length < 8192 && Math.hypot(x - last[0], y - last[1]) >= 1.5 / camera.zoom) {
        setGesture({ ...gesture, points: [...gesture.points, [x, y]] });
      }
    } else {
      const dx = x - gesture.start[0];
      const dy = y - gesture.start[1];
      const rect =
        gesture.type === "move"
          ? { ...gesture.item, x: gesture.item.x + dx, y: gesture.item.y + dy }
          : {
              ...gesture.item,
              width: Math.max(70, gesture.item.width + dx),
              height: Math.max(45, gesture.item.height + dy),
            };
      setGesture({ ...gesture, rect });
    }
  }

  function finish(event: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) {
    if (!gesture || activePointer.current !== event.pointerId) return;
    activePointer.current = null;
    setGesture(null);
    if (cancelled) return;
    if (gesture.type === "draw") {
      if (gesture.points.length < 2) return;
      void perform(async () => {
        await boardService.add(path, { kind: "drawing", color: ink, ...strokeBounds(gesture.points) });
        await refresh();
      });
    } else if (gesture.type === "move" || gesture.type === "resize") {
      const { rect, item } = gesture;
      const change = gesture.type === "move" ? { x: rect.x, y: rect.y } : { width: rect.width, height: rect.height };
      if (rect.x === item.x && rect.y === item.y && rect.width === item.width && rect.height === item.height) return;
      setPendingRect({ id: item.id, rect });
      void perform(async () => {
        await boardService.edit(path, item.id, change);
        await refresh();
      }).finally(() => setPendingRect(null));
    }
  }

  const tools = [
    { name: "Note", icon: StickyNoteOutline, click: () => textForm("note") },
    { name: "Image", icon: ImageOutline, click: () => fileInput.current?.click() },
    { name: "Comment", icon: ChatOutline, click: () => textForm("comment") },
    {
      name: "Draw",
      icon: EditOutline,
      click: () => {
        setDrawing((d) => !d);
        choose(null);
      },
    },
    { name: "Link board", icon: LinkOutline, click: boardLink },
  ];

  return (
    <section className="design-board-workbench" aria-label={board.name}>
      {canEdit && (
        <div className="design-board-tools" role="toolbar" aria-label="Board tools">
          {tools.map((tool) => (
            <button
              key={tool.name}
              type="button"
              onClick={tool.click}
              disabled={busy && tool.name === "Image"}
              aria-pressed={tool.name === "Draw" ? drawing : undefined}
              title={tool.name}
            >
              <tool.icon />
              <span>{tool.name}</span>
            </button>
          ))}
          <input
            ref={fileInput}
            className="sr-only"
            type="file"
            aria-label="Upload board image"
            accept={imageTypes.join(",")}
            tabIndex={-1}
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = "";
              if (file) void upload(file);
            }}
          />
        </div>
      )}
      <div
        ref={viewport}
        role="region"
        className="design-board-viewport"
        data-drawing={drawing}
        aria-label="Board canvas"
        tabIndex={0}
        style={{
          backgroundPosition: `${camera.x}px ${camera.y}px`,
          backgroundSize: `${Math.max(7, 24 * camera.zoom)}px ${Math.max(7, 24 * camera.zoom)}px`,
        }}
        onPointerDown={start}
        onPointerMove={move}
        onPointerUp={(e) => finish(e, false)}
        onPointerCancel={(e) => finish(e, true)}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            setDrawing(false);
            choose(null);
          }
          if (!["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(event.key)) return;
          event.preventDefault();
          const dx = Number(event.key === "ArrowRight") - Number(event.key === "ArrowLeft");
          const dy = Number(event.key === "ArrowDown") - Number(event.key === "ArrowUp");
          if (selected && canEdit)
            void perform(async () => {
              await boardService.edit(path, selected.id, { x: selected.x + dx * 16, y: selected.y + dy * 16 });
              await refresh();
            });
          else setCamera((c) => ({ ...c, x: c.x - dx * 48, y: c.y - dy * 48 }));
        }}
        onDragOver={(event) => {
          if (canEdit && event.dataTransfer.types.includes("Files")) event.preventDefault();
        }}
        onDrop={(event) => {
          event.preventDefault();
          const file = event.dataTransfer.files[0];
          if (canEdit && file && !busy) void upload(file, worldPoint(point(event.clientX, event.clientY), camera));
        }}
      >
        {!board.items.length && !gesture && (
          <div className="design-board-empty" aria-hidden="true">
            <GridOutline />
            <span>{canEdit ? "Add a note or drop an image here" : "This board is empty"}</span>
          </div>
        )}
        <div
          className="design-board-world"
          style={{ transform: `translate(${camera.x}px, ${camera.y}px) scale(${camera.zoom})` }}
        >
          {board.items.map((item) => {
            const rect =
              gesture && (gesture.type === "move" || gesture.type === "resize") && gesture.item.id === item.id
                ? gesture.rect
                : pendingRect?.id === item.id
                  ? pendingRect.rect
                  : item;
            const Glyph = glyphs[item.kind];
            const isSelected = item.id === selection;
            return (
              <div
                key={item.id}
                role="group"
                aria-label={names[item.kind]}
                tabIndex={0}
                data-item={item.id}
                data-kind={item.kind}
                data-selected={isSelected}
                className="design-board-item"
                onFocus={() => choose(item.id)}
                onDoubleClick={() => {
                  if (canEdit && (item.kind === "note" || (item.kind === "comment" && userId === item.created_by)))
                    textForm(item.kind, item);
                }}
                style={{
                  left: rect.x,
                  top: rect.y,
                  width: rect.width,
                  height: rect.height,
                  backgroundColor: item.kind === "note" ? item.color || noteColors[0] : undefined,
                }}
              >
                {item.kind === "drawing" ? (
                  <svg
                    width="100%"
                    height="100%"
                    viewBox={`0 0 ${item.width} ${item.height}`}
                    role="img"
                    aria-label="Freehand drawing"
                    overflow="visible"
                  >
                    <polyline
                      points={item.points?.map((p) => p.join(",")).join(" ")}
                      fill="none"
                      stroke={item.color || ink}
                      strokeWidth="3"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                ) : item.kind === "image" ? (
                  <img
                    src={getFileURL(item.asset_url ?? "")}
                    alt={item.text || "Uploaded board image"}
                    draggable={false}
                    loading="lazy"
                  />
                ) : item.kind === "board" ? (
                  <>
                    <div className="design-board-item-tag">
                      <Glyph />
                      Linked board
                    </div>
                    <Link className="design-board-portal" to={`${base}/${item.target_board_id}`}>
                      {titles.get(item.target_board_id ?? "") || "Open board"}
                      <ArrowNarrowRightOutline />
                    </Link>
                  </>
                ) : (
                  <>
                    <div className="design-board-item-tag">
                      <Glyph />
                      {item.kind === "comment" ? item.author_name : "Note"}
                    </div>
                    <div className="design-board-text">{item.text}</div>
                  </>
                )}
                {canEdit && isSelected && item.kind !== "drawing" && (
                  <span data-resize="" className="design-board-resize" title="Drag to resize" />
                )}
              </div>
            );
          })}
          {gesture?.type === "draw" && (
            <svg className="design-board-live-stroke" aria-hidden>
              <polyline
                points={gesture.points.map((p) => p.join(",")).join(" ")}
                fill="none"
                stroke={ink}
                strokeWidth="3"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          )}
        </div>
      </div>
      {busy && (
        <div className="design-board-feedback" role="status">
          Uploading image…
        </div>
      )}
      {error && (
        <div className="design-board-feedback" role="alert">
          {error}
          <button aria-label="Dismiss error" onClick={() => setError("")}>
            ×
          </button>
        </div>
      )}
      {selected && (canEdit || selected.kind === "image") && (
        <div className="design-board-selection">
          {confirmDelete ? (
            <>
              <span>Delete {selected.kind}?</span>
              <Button
                stretch="auto"
                size="sm"
                label="Cancel"
                variant="secondary"
                onClick={() => setConfirmDelete(false)}
              />
              <Button
                stretch="auto"
                size="sm"
                label="Delete"
                variant="danger"
                onClick={() => {
                  void perform(async () => {
                    await boardService.remove(path, selected.id);
                    choose(null);
                    await refresh();
                  });
                }}
              />
            </>
          ) : (
            <>
              {selected.kind === "image" && selected.asset_url && (
                <a className="design-board-icon" href={getFileURL(selected.asset_url)} target="_blank" rel="noreferrer">
                  <ImageOutline />
                  Open image
                </a>
              )}
              {canEdit &&
                (selected.kind === "note" || (selected.kind === "comment" && selected.created_by === userId)) && (
                  <button
                    onClick={() => {
                      if (selected.kind === "note" || selected.kind === "comment") textForm(selected.kind, selected);
                    }}
                  >
                    <EditOutline />
                    Edit
                  </button>
                )}
              {canEdit && (selected.kind !== "comment" || selected.created_by === userId || isAdmin) && (
                <button onClick={() => setConfirmDelete(true)}>
                  <DeleteOutline />
                  Delete
                </button>
              )}
            </>
          )}
        </div>
      )}
      <div className="design-board-zoom" aria-label="Board view controls">
        <button aria-label="Zoom out" onClick={() => setCamera((c) => zoomAt(c, center(), 1 / 1.25))}>
          <MinusOutline />
        </button>
        <span>{Math.round(camera.zoom * 100)}%</span>
        <button aria-label="Zoom in" onClick={() => setCamera((c) => zoomAt(c, center(), 1.25))}>
          <AddOutline />
        </button>
        <button
          aria-label="Fit to contents"
          title="Fit to contents"
          onClick={() => {
            const el = viewport.current;
            if (el) setCamera(fitItems(board.items, el.clientWidth, el.clientHeight));
          }}
        >
          <FullScreenOutline />
        </button>
      </div>
    </section>
  );
}
