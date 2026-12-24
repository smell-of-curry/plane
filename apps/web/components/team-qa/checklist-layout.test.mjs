/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "checklist.tsx"), "utf8");
const checklist = source.slice(source.indexOf("export function Checklist"));

test("What to test leads the checklist and unlisted-bug help sits below it", () => {
  const heading = checklist.indexOf("What to test");
  const list = checklist.indexOf("<ol ");
  const manage = checklist.indexOf("<ManageChecks");
  const retired = checklist.indexOf("build.retired.length");
  const unlisted = checklist.indexOf('t("team_qa.unlisted_bug")');

  assert.ok(heading > 0, "checklist still labels What to test");
  assert.ok(list > heading, "checks follow What to test");
  assert.ok(manage > list, "lead actions stay after the checks");
  assert.ok(unlisted > heading, "unlisted-bug help is no longer above What to test");
  assert.ok(unlisted > list, "unlisted-bug help sits below the check list");
  assert.ok(unlisted > manage, "unlisted-bug help sits below checklist management");
  assert.ok(unlisted > retired, "unlisted-bug help sits below replaced checks");
});

test("check step editors stay labelled and expandable", () => {
  assert.match(source, /aria-label=\{t\("edit"\) \+ " " \+ title\}/);
  assert.match(source, /aria-expanded=\{editing === field\}/);
  assert.match(source, /aria-label=\{title\}/);
});
