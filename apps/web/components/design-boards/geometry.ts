/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import type { Point, Rect } from "./service";

export type Camera = { x: number; y: number; zoom: number };
export const initialCamera: Camera = { x: 0, y: 0, zoom: 1 };
export function worldPoint([x, y]: Point, camera: Camera): Point {
  return [Math.round((x - camera.x) / camera.zoom), Math.round((y - camera.y) / camera.zoom)];
}
export function zoomAt(camera: Camera, [x, y]: Point, factor: number): Camera {
  const zoom = Math.min(3, Math.max(0.15, camera.zoom * factor));
  return {
    zoom,
    x: x - ((x - camera.x) * zoom) / camera.zoom,
    y: y - ((y - camera.y) * zoom) / camera.zoom,
  };
}
export function fitItems(items: Rect[], width: number, height: number): Camera {
  if (!items.length) return initialCamera;
  const left = Math.min(...items.map((i) => i.x));
  const top = Math.min(...items.map((i) => i.y));
  const right = Math.max(...items.map((i) => i.x + i.width));
  const bottom = Math.max(...items.map((i) => i.y + i.height));
  const fit = Math.max(0.01, Math.min(1, (width - 70) / (right - left), (height - 110) / (bottom - top)));
  return {
    x: (width - (right - left) * fit) / 2 - left * fit,
    y: (height - (bottom - top) * fit) / 2 - top * fit,
    zoom: fit,
  };
}
/** Prefer an empty patch near the viewport center. A full viewport still accepts cards. */
export function placeCard(items: Rect[], camera: Camera, viewport: Point, width: number, height: number): Rect {
  const [cx, cy] = worldPoint([viewport[0] / 2, viewport[1] / 2], camera);
  const center = { x: Math.round(cx - width / 2), y: Math.round(cy - height / 2), width, height };
  const padding = 16;
  const offsets = [
    [0, 0],
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
    [1, 1],
    [-1, 1],
    [1, -1],
    [-1, -1],
  ];
  for (const [dx, dy] of offsets) {
    const x = center.x + dx * (width + padding);
    const y = center.y + dy * (height + padding);
    const left = x * camera.zoom + camera.x;
    const top = y * camera.zoom + camera.y;
    if (
      left < 8 ||
      top < 55 ||
      left + width * camera.zoom > viewport[0] - 8 ||
      top + height * camera.zoom > viewport[1] - 45
    )
      continue;
    if (
      items.every(
        (item) =>
          x + width + padding <= item.x ||
          item.x + item.width + padding <= x ||
          y + height + padding <= item.y ||
          item.y + item.height + padding <= y
      )
    )
      return { ...center, x, y };
  }
  const offset = (items.length % 5) * 12;
  return { ...center, x: center.x + offset, y: center.y + offset };
}

export function strokeBounds(path: Point[]): Rect & { points: Point[] } {
  const xs = path.map(([x]) => x);
  const ys = path.map(([, y]) => y);
  const x = Math.min(...xs) - 3;
  const y = Math.min(...ys) - 3;
  return {
    x,
    y,
    width: Math.max(...xs) - x + 3,
    height: Math.max(...ys) - y + 3,
    points: path.map(([px, py]) => [px - x, py - y]),
  };
}
