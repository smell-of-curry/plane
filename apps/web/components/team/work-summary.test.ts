/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { describe, expect, it } from "vitest";
import type { TeamPerson, TeamTask, TeamWait } from "./types";
import { boardRows, groupWaits, isOverdue, nextAction, openTasks, taskStatus, waitHref, waitText, waitingOn } from "./work-summary";
import type { WorkIndex } from "./work-summary";

const person = (id: string, extra: Partial<TeamPerson> = {}) =>
  ({ id, name: id.toUpperCase(), automated: false, paused: false, ...extra }) as TeamPerson;

const wait = (extra: Partial<TeamWait> = {}): TeamWait => ({
  id: "request:r1",
  kind: "question",
  on: ["bea"],
  since: "2026-01-02T00:00:00Z",
  summary: "",
  identifier: "TEAM-1",
  name: "Shared",
  project: "Team",
  qa: false,
  room_id: null,
  message_id: null,
  target: null,
  ...extra,
});

const request = {
  id: "r1",
  room_id: "room",
  message_id: 7,
  author_id: "ada",
  recipient_id: "me",
  text: "Which biome?",
  created_at: "2026-01-02T00:00:00Z",
  kind: "question",
  issue_id: null,
};

const index = (extra: Partial<WorkIndex> = {}): WorkIndex => ({
  me: "me",
  people: [person("ada"), person("bea"), person("me")],
  requests: [],
  ...extra,
});

describe("work summary", () => {
  it("shows private request text to the recipient, and admin summary without a private room link", () => {
    expect(waitText(wait(), index())).toBe("");
    expect(waitHref("ws", wait(), index())).toBe("/ws/browse/TEAM-1/");
    const mine = index({ requests: [request] });
    expect(waitText(wait({ on: ["me"] }), mine)).toBe("Which biome?");
    expect(waitHref("ws", wait({ on: ["me"] }), mine)).toBe("/ws/people/room/?message=7");
    expect(waitText(wait({ summary: "Need the spawn table." }), index())).toBe("Need the spawn table.");
    expect(waitHref("ws", wait({ summary: "Need the spawn table." }), index())).toBe("/ws/browse/TEAM-1/");
  });

  it("links blockers to the prerequisite and QA waits to the review", () => {
    const blocker = wait({ id: "blocker:1", kind: "blocker", target: { identifier: "TEAM-2", name: "Model" } });
    expect(waitHref("ws", blocker, index())).toBe("/ws/browse/TEAM-2/");
    expect(nextAction(blocker)).toBe("Finish TEAM-2 · Model");
    expect(waitText(blocker, index())).toBe("Model");
    expect(waitHref("ws", wait({ id: "qa_fix:1", qa: true }), index())).toBe("/ws/browse/TEAM-1/#qa");
  });

  it("names who is needed, including the viewer and unowned work", () => {
    expect(waitingOn(wait(), index(), "ada")).toBe("BEA");
    expect(waitingOn(wait({ on: ["me"] }), index(), "ada")).toBe("you");
    expect(waitingOn(wait({ on: ["ada"] }), index(), "ada")).toBe("their own work");
    expect(waitingOn(wait({ on: ["me"] }), index(), "me")).toBe("your own work");
    expect(waitingOn(wait({ on: [] }), index(), "ada")).toMatch(/Reassign/);
    expect(waitingOn(wait({ on: [], kind: "qa_checks" }), index(), "ada")).toBe("an available QA tester");
    const blocker = wait({
      id: "blocker:1",
      kind: "blocker",
      on: [],
      target: { identifier: "TEAM-2", name: "Model" },
    });
    expect(waitingOn(blocker, index(), "ada")).toBe("TEAM-2 · Model");
    expect(nextAction(blocker)).toMatch(/Assign an owner/);
    expect(waitText(blocker, index())).toBe("Model");
  });

  it("describes assigned work honestly for staff and agents", () => {
    const task = { identifier: "TEAM-1", status: "assigned", state_group: "started" } as TeamTask;
    expect(taskStatus(person("ada"), task).label).toBe("In progress");
    expect(taskStatus(person("ada", { automated: true }), task).label).toBe("Assigned · no active run");
  });

  it("marks only past dates overdue", () => {
    expect(isOverdue("2026-01-01", "2026-01-02")).toBe(true);
    expect(isOverdue("2026-01-02", "2026-01-02")).toBe(false);
    expect(isOverdue(null, "2026-01-02")).toBe(false);
  });

  it("puts waits on the viewer first, then the oldest", () => {
    const rows = boardRows(
      index({
        people: [
          person("ada", {
            waiting: [
              wait({ id: "new", since: "2026-01-05T00:00:00Z" }),
              wait({ id: "old", since: "2026-01-01T00:00:00Z" }),
              wait({ id: "mine", since: "2026-01-09T00:00:00Z", on: ["me"] }),
            ],
          }),
          person("me", { work: [{ identifier: "TEAM-1" } as TeamTask] }),
        ],
      })
    );
    expect(rows.waits.map((row) => row.wait.id)).toEqual(["mine", "old", "new"]);
    expect(rows.busy.map((row) => row.id)).toEqual(["me"]);
    expect(rows.idle).toEqual([]);
  });

  it("hides a task already shown as a wait and keeps distinct waits", () => {
    const ada = person("ada", {
      work: [
        { id: "1", identifier: "ADDON-380" } as TeamTask,
        { id: "2", identifier: "ADDON-381" } as TeamTask,
      ],
      waiting: [
        wait({ id: "request:a", identifier: "ADDON-380", on: ["bea"] }),
        wait({ id: "request:b", identifier: "ADDON-380", on: ["me"] }),
      ],
    });
    expect(openTasks(ada).map((task) => task.identifier)).toEqual(["ADDON-381"]);
    const rows = boardRows(index({ people: [ada, person("bea"), person("me")] }));
    expect(rows.waits.map((row) => row.wait.id)).toEqual(["request:b", "request:a"]);
    expect(rows.busy.map((row) => row.id)).toEqual(["ada"]);
    const cards = groupWaits(rows.waits);
    expect(cards).toHaveLength(1);
    expect(cards[0].items.map((item) => item.id)).toEqual(["request:b", "request:a"]);
  });
});
