/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { ChevronDownOutline, ChevronUpOutline, DragDropOutline, PinFilled } from "@makeplane/propel/icons";
import { Sortable } from "@plane/blocks/common";
import { singleWorkspaceSlug } from "@plane/utils";
import { defaultSections, mergeSectionOrder, moveRow, sidebarReorder, sidebarRows, visibleSections } from "./helpers";
import { saveOrder } from "./sidebar-controls";
import type { SectionKey } from "./types";
import { useTeamIndex } from "./use-team-index";

const sectionLabel: Record<SectionKey, string> = {
  navigation: singleWorkspaceSlug ? "Home" : "Home and workspace",
  favorites: "Favorites",
  projects: "Projects",
  groups: "Groups",
  people: "People",
};

type Entry = { id: string; label: string; pinned?: boolean };

function OrderList<T extends Entry>({ rows, save }: { rows: T[]; save: (items: T[]) => void }) {
  return (
    <div className="rounded-lg border border-subtle bg-layer-1 px-2 py-1">
      <Sortable<T>
        data={rows}
        keyExtractor={(item) => item.id}
        onChange={save}
        render={(item, i) => (
          <div className="flex min-h-8 items-center gap-1 px-1 text-secondary">
            <DragDropOutline className="mr-1 size-4 shrink-0 cursor-grab text-tertiary" aria-hidden />
            <span className="min-w-0 flex-1 truncate text-body-sm-regular text-primary">{item.label}</span>
            {item.pinned && <PinFilled className="size-3 text-accent-primary" aria-label="Pinned" />}
            {([-1, 1] as const).map((delta) => {
              const target = rows[i + delta];
              const name = "Move " + item.label + (delta === 1 ? " down" : " up");
              const Direction = delta === 1 ? ChevronDownOutline : ChevronUpOutline;
              return (
                <button
                  type="button"
                  key={delta}
                  aria-label={name}
                  title={name}
                  disabled={!target || Boolean(target.pinned) !== Boolean(item.pinned)}
                  onClick={() => save(moveRow(rows, i, i + delta))}
                  className="grid size-7 place-items-center rounded hover:bg-layer-1-hover disabled:opacity-30"
                >
                  <Direction className="size-3.5" aria-hidden />
                </button>
              );
            })}
          </div>
        )}
      />
    </div>
  );
}

export function SidebarOrderSettings({ slug }: { slug: string }) {
  const { data } = useTeamIndex(slug);
  if (!data?.sidebar) return null;
  const saved = data.sidebar.sections;
  const sections = visibleSections(saved, !!singleWorkspaceSlug).map((id) => ({ id, label: sectionLabel[id] }));
  return (
    <section className="flex flex-col gap-2">
      <div className="flex items-center justify-between">
        <h3 className="text-body-sm-medium text-primary">Sidebar order</h3>
        <button
          type="button"
          className="text-body-xs-medium text-accent-primary hover:underline"
          onClick={() => void saveOrder(slug, { sections: defaultSections, people: [], groups: [] })}
        >
          Reset order
        </button>
      </div>
      <OrderList
        rows={sections}
        save={(items) =>
          void saveOrder(slug, {
            sections: mergeSectionOrder(
              saved,
              items.map((item) => item.id)
            ),
          })
        }
      />
      {(["groups", "people"] as const).map((kind) => {
        const pinsOnly = kind === "groups" && !!singleWorkspaceSlug;
        const rows = sidebarRows(data, kind).filter((entry) => !pinsOnly || entry.pinned);
        return (
          rows.length > 1 && (
            <details key={kind} className="text-body-sm-regular text-secondary">
              <summary className="cursor-pointer py-1">
                Arrange {pinsOnly ? "pinned groups" : sectionLabel[kind]}
              </summary>
              <p className="mb-2 text-body-xs-regular text-tertiary">Pinned conversations stay at the top.</p>
              <OrderList
                rows={rows}
                save={(items) => void saveOrder(slug, sidebarReorder(items, data.sidebar, kind, false))}
              />
            </details>
          )
        );
      })}
    </section>
  );
}
