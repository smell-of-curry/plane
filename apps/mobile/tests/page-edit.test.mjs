/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as Y from "yjs";
import { editableLines, applyEdits, lineText } from "../lib/page-edit.ts";

function fixture() {
  const doc = new Y.Doc();
  const paragraph = new Y.XmlElement("paragraph");
  const text = new Y.XmlText();
  text.insert(0,"Check 🟠 first", {bold: {}});
  paragraph.insert(0,[text]);
  const media = new Y.XmlElement("image");
  media.setAttribute("src","/example");
  doc.getXmlFragment("default").insert(0,[paragraph,media]);
  return {doc, text};
}

test("mobile updates preserve marks and images when reopened from the shared binary", () => {
  const {doc} = fixture();
  assert.ok(applyEdits(doc, editableLines(doc), {0:"Check 🟢 first"}, "Next step"));
  const peer = new Y.Doc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
  const lines = editableLines(peer);
  assert.deepEqual(lines.map((line) => line.initial), ["Check 🟢 first","Next step"]);
  assert.ok(lines[0].node.toDelta()[0].attributes.bold);
  assert.match(peer.getXmlFragment("default").toString(), /src="\/example"/);
});

test("a teammate editing the same span prevents the entire stale save", () => {
  const {doc, text} = fixture();
  const before = editableLines(doc);
  text.insert(0, "Updated ");
  assert.equal(applyEdits(doc,before,{0:"Overwrite"},"Extra"),false);
  assert.equal(lineText(text),"Updated Check 🟠 first");
  assert.equal(editableLines(doc).length,1);
});
