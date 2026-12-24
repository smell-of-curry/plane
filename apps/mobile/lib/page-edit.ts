/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import * as Y from "yjs";

export type EditableLine = { node: Y.XmlText; initial: string; name: string; title: boolean };

export function lineText(node: Y.XmlText): string {
  return node.toDelta().map((span: {insert: unknown}) => typeof span.insert === "string" ? span.insert : "").join("");
}

// Keep references to individual rich text nodes. Rebuilding the document from
// plain text would lose links, media, tables and other users' changes.
export function editableLines(doc: Y.Doc) {
  const result: EditableLine[] = [];
  function collect(parent: Y.XmlFragment, name: string, title: boolean, depth: number) {
    if (depth > 48) return;
    for (const node of parent.toArray()) {
      if (node instanceof Y.XmlText) {
        const initial = lineText(node);
        if (initial.length === node.length) result.push({node, initial, name, title});
      } else if (node instanceof Y.XmlElement) {
        const label = node.nodeName === "heading" ? "Heading" : node.nodeName === "paragraph" ? "Paragraph" : name;
        collect(node, label, title, depth + 1);
      }
    }
  }
  collect(doc.getXmlFragment("title"), "Title", true, 0);
  collect(doc.getXmlFragment("default"), "Text", false, 0);
  return result;
}

function replaceText(node: Y.XmlText, before: string, next: string) {
  let first = 0;
  let last = 0;
  while (first < before.length && first < next.length && before[first] === next[first]) first++;
  if (first && /[\uD800-\uDBFF]/.test(before[first-1])) first--;
  while (last < Math.min(before.length, next.length) - first && before.at(-last-1) === next.at(-last-1)) last++;
  if (last && /[\uDC00-\uDFFF]/.test(before[before.length-last])) last--;
  const inserted = next.slice(first, next.length - last);
  const removed = before.length - last - first;
  // Insert first so replacing an entire marked span can inherit its formatting.
  let end = 0;
  const styles = node.toDelta().find((span: {insert: string}) => (end += span.insert.length) > first)?.attributes;
  if (inserted) node.insert(first, inserted, styles);
  if (removed) node.delete(first + inserted.length, removed);
}

export function applyEdits(doc: Y.Doc, lines: EditableLine[], drafts: Record<number, string>, extra: string) {
  const changed = lines.filter((line, i) => drafts[i] != null && drafts[i] !== line.initial);
  const current = new Set(editableLines(doc).map((line) => line.node));
  if (changed.some(({node, initial}) => !current.has(node) || lineText(node) !== initial)) return false;
  doc.transact(() => {
    lines.forEach(({node, initial}, i) => {
      if (drafts[i] != null && drafts[i] !== initial) replaceText(node, initial, drafts[i]);
    });
    const root = doc.getXmlFragment("default");
    for (const text of extra.trim().split(/\r?\n/).filter((value) => value.trim())) {
      const paragraph = new Y.XmlElement("paragraph");
      const content = new Y.XmlText();
      content.insert(0, text);
      paragraph.insert(0, [content]);
      root.insert(root.length, [paragraph]);
    }
  });
  return true;
}
