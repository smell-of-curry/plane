/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { shouldMountHomePeek } from "./peek-mount";

const dir = dirname(fileURLToPath(import.meta.url));
const readHome = (name: string) => readFileSync(join(dir, name), "utf8");
const readPeekOverview = (name: string) => readFileSync(join(dir, "../issues/peek-overview", name), "utf8");

describe("shouldMountHomePeek", () => {
  it("skips a closed peek that has never opened", () => {
    expect(shouldMountHomePeek({ isPeekOpen: false, hasOpenedPeek: false })).toBe(false);
  });

  it("mounts when the existing isPeekOpen store flag is set", () => {
    expect(shouldMountHomePeek({ isPeekOpen: true, hasOpenedPeek: false })).toBe(true);
  });

  it("keeps the loaded host after first open so a later peek can remount listeners", () => {
    expect(shouldMountHomePeek({ isPeekOpen: false, hasOpenedPeek: true })).toBe(true);
  });
});

describe("home peek split", () => {
  it("keeps the closed home root off the peek-overview bundle", () => {
    const root = readHome("root.tsx");
    expect(root).toContain('from "./peek"');
    expect(root).not.toContain("peek-overview");
    expect(root).not.toContain("IssuePeekOverview");
    expect(root).not.toContain("HomePeekOverviewsRoot");
  });

  it("lazy-loads the overview behind the isPeekOpen guard", () => {
    const peek = readHome("peek.tsx");
    expect(peek).toContain("lazy(");
    expect(peek).toContain("isPeekOpen");
    expect(peek).toContain("shouldMountHomePeek");
    expect(peek).toContain('import("../issues/peek-overview/peek-overviews")');
    expect(peek).not.toMatch(/import \{[^}]*IssuePeekOverview/);
    expect(peek).not.toMatch(/import \{[^}]*HomePeekOverviewsRoot/);
  });

  it("still mounts the overview from the store flag so recents deep links can open peek", () => {
    const overviews = readPeekOverview("peek-overviews.tsx");
    expect(overviews).toContain("isPeekOpen");
    expect(overviews).toContain("<IssuePeekOverview />");
  });

  it("keeps peek keyboard, outside-click, and work-item deep link on the overview", () => {
    const view = readPeekOverview("view.tsx");
    const header = readPeekOverview("header.tsx");
    expect(view).toContain('useKeypress("Escape"');
    expect(view).toContain("usePeekOverviewOutsideClickDetector");
    expect(view).toContain("transition-all duration-300");
    expect(header).toContain("generateWorkItemLink");
    expect(header).toContain("href={workItemLink}");
  });
});
