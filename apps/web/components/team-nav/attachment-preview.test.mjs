/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { previewKind } from "../issues/attachment/preview-kind.ts";

test("review images and videos open in a media preview", () => {
  assert.equal(previewKind("Offline client - Battle loot.png"), "image");
  assert.equal(previewKind("Client 2.PNG"), "image");
  assert.equal(previewKind("Walkthrough.webm"), "video");
});

test("documents and active content retain download behavior", () => {
  for (const name of ["capture.png.html", "active.svg", "client.js", "export.zip", ""]) {
    assert.equal(previewKind(name), undefined);
  }
});
