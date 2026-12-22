/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { createServer } from "node:http";

// The CI app connects to the simulator host only. No accounts or external workspace are involved.
const uuid = (n) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const me = uuid(1),
  peer = uuid(2),
  project = uuid(3),
  room = uuid(4),
  moduleId = uuid(5),
  state = uuid(6);
const date = new Date().toISOString();
const person = (id, name) => ({ id, name, role: "Engineer", projects: [project], avatar: null });
const direct = {
  id: room,
  kind: "direct",
  name: "",
  members: [me, peer],
  pinned: false,
  muted: false,
  working: [],
  typing: [],
  updated_at: date,
  unread: 0,
  has_messages: true,
  preview: "All set for the demo",
};
const group = { ...direct, id: uuid(10), kind: "group", name: "Release room", preview: "Daily progress" };
const team = {
  me,
  people: [person(me, "Alex"), person(peer, "Morgan")],
  projects: [{ id: project, identifier: "DEMO", name: "Server Updates" }],
  rooms: [direct, group],
  requests: [],
  alerts: [],
  preferences: { push: false, email: false },
};
const message = (id, text, author = peer, room_id = room) => ({
  id,
  text,
  room_id,
  author_id: author,
  created_at: date,
  mentions: [],
  files: [],
  reactions: {},
});
const thread = [message(1, "Morning team", me), message(2, direct.preview)];
const archive = Array.from({ length: 45 }, (_, i) => message(21 + i, "Progress report " + (i + 1), peer, group.id));
const item = { id: uuid(7), identifier: "DEMO-7", project_id: project, name: "Check the preview", state: "Backlog" };
const review = {
  id: uuid(18),
  name: "Arcade update",
  project_id: project,
  available: true,
  pending: 2,
  needs_answer: true,
  identifier: "DEMO-18",
};
const pendingCheck = { players: 1, status: "untested", tester_id: null, tester: null, bug: null };
const checks = [
  {
    ...pendingCheck,
    records: [],
    id: uuid(19),
    action: "Open the shop.",
    platform: "PC",
    expected: "The prices are visible.",
    setup: "Use a test save.",
  },
  {
    ...pendingCheck,
    records: [],
    id: uuid(20),
    action: "Tap a covered tile.",
    platform: "Mobile",
    expected: "Only one tile turns over. On failure, record your tap.",
    setup: "Open a new game.",
  },
];
const prefix = "/api/workspaces/example/";
let keyboardTop = 0;
let confirmSend;
let signedOut = false;
let unavailable = false;
const streams = new Set();
const counts = {};
const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const path = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : url.pathname;
  const send = (value, status = 200) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(value));
  };
  if (path === "/keyboard") {
    if (req.method === "POST") keyboardTop = Number(url.searchParams.get("top"));
    return send({ top: keyboardTop });
  }
  if (path === "/counts") return send(counts);
  if (path === "/confirm") {
    const released = confirmSend ? 1 : 0;
    confirmSend?.();
    confirmSend = undefined;
    return send({ released });
  }
  if (path === "/reset") {
    confirmSend?.();
    confirmSend = undefined;
    keyboardTop = 0;
    team.alerts = url.searchParams.has("notice")
      ? [
          {
            id: uuid(25),
            text: "Arcade needs a decision",
            project_id: project,
            issue_id: review.id,
            kind: "qa",
            created_at: date,
          },
        ]
      : [];
    thread.length = 2;
    direct.id = url.searchParams.has("delayed") ? uuid(14) : room;
    for (const entry of thread) entry.room_id = direct.id;
    archive.length = 45;
    direct.preview = thread[1].text;
    group.unread = 0;
    item.name = "Check the preview";
    signedOut = url.searchParams.has("signedout");
    unavailable = url.searchParams.has("unavailable");
    for (const key of Object.keys(counts)) delete counts[key];
    return send({});
  }
  if (path === "/publish") {
    if (url.searchParams.has("group")) {
      archive.push(message(66, "New group message", peer, group.id));
      group.unread = 1;
    } else {
      item.name = "Revised preview";
    }
    for (const stream of streams) stream.write("data: team:refresh\n\n");
    return send({});
  }
  if (path === "/live/team/example/events") {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
    res.write("retry: 3000\n\n: connected\n\n");
    streams.add(res);
    const timer = setInterval(() => res.write(": keepalive\n\n"), 15000);
    res.on("close", () => {
      streams.delete(res);
      clearInterval(timer);
    });
    return;
  }
  const key = req.method + " " + path;
  console.log(key, url.search);
  counts[key] = (counts[key] || 0) + 1;
  if (path === "/auth/get-csrf-token/") return send({ csrf_token: "demo" });
  if (path === "team/index/") {
    if (unavailable) return send({}, 503);
    if (signedOut) return send({ detail: "Authentication credentials were not provided." }, 401);
    return send(team);
  }
  if (path === "team/feed/") return send({ posts: [], last_visit: date });
  if (path === "team/qa/") return send([review]);
  if (path === "team/qa/" + review.id + "/") {
    if (req.method !== "GET") return send({ detail: "A read-only preview cannot record a result." }, 409);
    return send({
      enabled: true,
      name: review.name,
      issue_id: review.id,
      can_test: true,
      can_manage: true,
      can_release: false,
      history: [],
      build: {
        id: uuid(21),
        server: "Preview",
        beh: "a".repeat(40),
        res: "b".repeat(40),
        join: "Hub",
        available: true,
        change: "A player can use the arcade.",
        risks: "Internal build note.",
        questions: "Which rewards are available?",
        lead_asked_at: team.alerts.length ? date : null,
        reason: "",
        records: [],
        approved_at: null,
        approved_by: null,
        superseded_at: null,
        checks,
      },
    });
  }
  if (path === "team/profile/" + me + "/") {
    if (counts[key] > 1) await new Promise((done) => setTimeout(done, 550));
    return send({ person: team.people[0], work: [item], activity: [] });
  }
  if (path === "projects/" + project + "/modules/")
    return send([
      { id: moduleId, name: "Inventory", status: "in-progress", total_issues: 3, completed_issues: 1 },
      { id: uuid(8), name: "Navigation", status: "planned", total_issues: 0, completed_issues: 0 },
    ]);
  if (path === "projects/" + project + "/states/")
    return send([{ id: state, name: "Backlog", sequence: 1, color: "#62697B", group: "backlog" }]);
  if (path === "projects/" + project + "/issues/") {
    const filter = url.searchParams.get("module");
    const issues = [
      {
        ...item,
        name: filter === moduleId ? "Filtered task" : "Open task",
        state_id: state,
        module_ids: [moduleId],
        sequence_id: 7,
        assignee_ids: [],
        priority: "none",
      },
    ];
    return send({ results: issues, next_page_results: false });
  }
  if (path.startsWith("team/rooms/")) {
    const target = team.rooms.find((r) => r.id === path.split("/")[2]);
    if (target) {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const body = raw ? JSON.parse(raw) : {};
      if (!path.endsWith("/messages/")) {
        if (body.read) {
          target.unread = 0;
          counts["read:" + body.read] = (counts["read:" + body.read] || 0) + 1;
        }
        if (typeof body.pinned === "boolean") target.pinned = body.pinned;
        if (typeof body.muted === "boolean") target.muted = body.muted;
        return send(target);
      }
      const rows = target === direct ? thread : archive;
      if (req.method === "POST") {
        if (target.id === uuid(14) && rows.length === 2)
          await new Promise((resolve) => {
            confirmSend = resolve;
          });
        const next = message(rows.at(-1).id + 1, body.text, me, target.id);
        rows.push(next);
        target.preview = next.text;
        return send(next, 201);
      }
      const before = Number(url.searchParams.get("before"));
      const search = url.searchParams.get("q");
      const hits = rows.filter((m) => (!before || m.id < before) && (!search || m.text.includes(search)));
      return send({ messages: hits.slice(-25), room: target, more: hits.length > 25 });
    }
  }
  return send({ detail: "Unknown fixture path" }, 404);
});
server.listen(8765, "127.0.0.1");
