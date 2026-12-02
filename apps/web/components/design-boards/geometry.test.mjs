/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { fitItems, initialCamera, placeCard, strokeBounds, worldPoint, zoomAt } from "./geometry.ts";

test("zoom keeps the world point under the cursor fixed after panning", () => {
  const camera = { x: -220, y: 190, zoom: 1.5 };
  const anchor = [200, 100];
  const next = zoomAt(camera, anchor, 1.25);
  assert.deepEqual(worldPoint(anchor, camera), worldPoint(anchor, next));
});
test("fits a board with negative coordinates into a narrow viewport", () => {
  const items = [
    { x: -850, y: -250, width: 200, height: 75 },
    { x: 350, y: 400, width: 120, height: 120 },
  ];
  const { x, y, zoom } = fitItems(items, 360, 640);
  for (const item of items) {
    assert.ok(x + item.x * zoom >= 0);
    assert.ok(y + item.y * zoom >= 0);
    assert.ok(x + (item.x + item.width) * zoom <= 360);
    assert.ok(y + (item.y + item.height) * zoom <= 640);
  }
  assert.deepEqual(fitItems([], 360, 640), initialCamera);
});
test("strokes store local coordinates and retain their original position and dimensions when moved", () => {
  const points = [
    [-30, 50],
    [-27, 56],
    [-22, 51],
  ];
  const s = strokeBounds(points);
  assert.deepEqual(
    s.points.map(([x, y]) => [x + s.x, y + s.y]),
    points
  );
  assert.deepEqual([s.width, s.height], [14, 12]);
  assert.ok(
    strokeBounds([
      [0, 0],
      [0, 80],
    ]).width >= 1
  );
});

test("a newly added note leaves existing notes visible when the viewport has room", () => {
  const viewport = [1000, 650];
  const first = placeCard([], initialCamera, viewport, 200, 160);
  const next = placeCard([first], initialCamera, viewport, 200, 160);
  assert.ok(next.x >= first.x + first.width);
  assert.ok(next.x + next.width <= viewport[0]);
});
