/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const dir = dirname(fileURLToPath(import.meta.url));
const read = (relative: string) => readFileSync(join(dir, relative), "utf8");

describe("sticky editor lazy split", () => {
  it("loads StickyEditor on demand and keeps object-ref plus focus semantics", () => {
    const lazySource = read("./sticky-editor-lazy.tsx");
    const inputs = read("./inputs.tsx");

    expect(inputs).toContain('from "./sticky-editor-lazy"');
    expect(inputs).toContain("ref={editorRef}");
    expect(inputs).not.toMatch(/from ["']@\/components\/editor\/sticky-editor["']/);
    expect(inputs).not.toMatch(/from ["']@\/components\/editor\/sticky-editor\/editor["']/);

    expect(lazySource).toContain('lazy(() =>');
    expect(lazySource).toContain('import("@/components/editor/sticky-editor/editor")');
    expect(lazySource).toContain("forwardRef");
    expect(lazySource).toContain("<Suspense");
    expect(lazySource).toContain("ref={ref}");
    expect(lazySource).toContain('focus("end")');
    expect(lazySource).toContain("handleEditorReady");
    expect(lazySource).toContain("pendingFocusRef");
    expect(lazySource).not.toMatch(/^import \{[^}]*StickyEditor/m);
    expect(lazySource).toMatch(/import type \{ EditorRefApi \} from ["']@plane\/editor["']/);
    expect(lazySource).not.toMatch(/^import \{[^}]+\} from ["']@plane\/editor["']/m);
  });

  it("keeps the same empty placeholder copy on the loading fallback", () => {
    const lazySource = read("./sticky-editor-lazy.tsx");
    const inputs = read("./inputs.tsx");

    expect(inputs).toContain('return "Click to type here"');
    expect(lazySource).toContain("stickyEditorPlaceholder(props.placeholder, props.initialValue ?? \"\")");
    expect(lazySource).toContain("{placeholder}");
  });

  it("does not pull the editor into stickies chrome that renders without notes", () => {
    const widget = read("../widget.tsx");
    const list = read("../layout/stickies-list.tsx");
    const truncated = read("../layout/stickies-truncated.tsx");
    const home = read("../../home/home-dashboard-widgets.tsx");

    for (const source of [widget, list, truncated, home]) {
      expect(source).not.toMatch(/sticky-editor\/editor/);
      expect(source).not.toMatch(/from ["']@\/components\/editor\/sticky-editor["']/);
      expect(source).not.toMatch(/from ["']@plane\/editor["']/);
    }

    expect(home).toContain('from "../stickies/widget"');
    expect(list).toContain("workspaceStickyIds.length === 0");
  });
});
