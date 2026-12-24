/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import * as Y from "yjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TDocumentPayload } from "@plane/types";
import type { FetchPayloadWithContext, HocusPocusServerContext, StorePayloadWithContext } from "@/types";

const hooks = vi.hoisted(() => ({
  fetch: undefined as undefined | ((payload: FetchPayloadWithContext) => Promise<Uint8Array>),
  store: undefined as undefined | ((payload: StorePayloadWithContext) => Promise<void>),
}));

const pageService = vi.hoisted(() => ({
  fetchDescriptionBinary: vi.fn(),
  fetchDetails: vi.fn(),
  updateDescriptionBinary: vi.fn(),
}));

vi.mock("@hocuspocus/extension-database", () => ({
  Database: class {
    constructor(configuration: {
      fetch: (payload: FetchPayloadWithContext) => Promise<Uint8Array>;
      store: (payload: StorePayloadWithContext) => Promise<void>;
    }) {
      hooks.fetch = configuration.fetch;
      hooks.store = configuration.store;
    }
  },
}));

vi.mock("@/services/page/handler", () => ({
  getPageService: () => pageService,
}));

vi.mock("@plane/logger", () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

vi.mock("@/utils/broadcast-error", () => ({ broadcastError: vi.fn() }));
vi.mock("@/extensions/force-close-handler", () => ({ forceCloseDocumentAcrossServers: vi.fn() }));

vi.mock("@plane/editor/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@plane/editor/server")>();
  return {
    ...actual,
    getAllDocumentFormatsFromDocumentEditorBinaryData: vi.fn(actual.getAllDocumentFormatsFromDocumentEditorBinaryData),
  };
});

import {
  getAllDocumentFormatsFromDocumentEditorBinaryData,
  getBinaryDataFromDocumentEditorHTMLString,
} from "@plane/editor/server";
import { Database } from "@/extensions/database";

const PAGE_ID = "page-1";
const TITLE = "Wiki Title";
const HEADING = "Section heading";
const BODY_HTML = `<h1>${HEADING}</h1><p>Body text</p>`;

const context = {
  documentType: "project_page",
  workspaceSlug: "w",
  projectId: "p",
  userId: "u",
  cookie: "c",
} as HocusPocusServerContext;

const decodeBinary = (binary: Uint8Array | string) => {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, typeof binary === "string" ? Buffer.from(binary, "base64") : binary);
  return doc;
};

const expectPersistedFields = (payload: TDocumentPayload) => {
  expect(Object.keys(payload).sort()).toEqual(["description_binary", "description_html", "description_json"]);
  expect(payload.description_binary.length).toBeGreaterThan(0);
  expect(payload.description_html).toContain(HEADING);
  expect(payload.description_html).toContain("editor-heading-block");
  expect(JSON.stringify(payload.description_json)).toContain(HEADING);
  expect(payload).not.toHaveProperty("titleHTML");
  expect(payload).not.toHaveProperty("name");
};

const expectTitleAndHeadingInBinary = (binary: Uint8Array | string) => {
  const doc = decodeBinary(binary);
  try {
    expect(doc.getXmlFragment("title").toJSON()).toContain(TITLE);
    expect(doc.getXmlFragment("default").toJSON()).toContain(HEADING);
  } finally {
    doc.destroy();
  }
};

describe("Database document persistence", () => {
  beforeEach(() => {
    pageService.fetchDescriptionBinary.mockReset();
    pageService.fetchDetails.mockReset();
    pageService.updateDescriptionBinary.mockReset().mockResolvedValue({});
    vi.mocked(getAllDocumentFormatsFromDocumentEditorBinaryData).mockClear();
    new Database();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("stores binary, html, and json without building unused title output", async () => {
    const binary = getBinaryDataFromDocumentEditorHTMLString(BODY_HTML, TITLE);

    await hooks.store!({
      context,
      state: binary,
      documentName: PAGE_ID,
      instance: {},
    } as StorePayloadWithContext);

    expect(getAllDocumentFormatsFromDocumentEditorBinaryData).toHaveBeenCalledTimes(1);
    expect(getAllDocumentFormatsFromDocumentEditorBinaryData).toHaveBeenCalledWith(binary, false);
    expect(pageService.updateDescriptionBinary).toHaveBeenCalledTimes(1);

    const [pageId, payload] = pageService.updateDescriptionBinary.mock.calls[0] as [string, TDocumentPayload];
    expect(pageId).toBe(PAGE_ID);
    expectPersistedFields(payload);
    expectTitleAndHeadingInBinary(payload.description_binary);
  });

  it("converts an HTML-only page and persists title plus headings in binary", async () => {
    pageService.fetchDescriptionBinary.mockResolvedValue(Buffer.alloc(0));
    pageService.fetchDetails.mockResolvedValue({ name: TITLE, description_html: BODY_HTML });

    const loaded = await hooks.fetch!({
      context,
      documentName: PAGE_ID,
      instance: {},
    } as FetchPayloadWithContext);

    expect(getAllDocumentFormatsFromDocumentEditorBinaryData).toHaveBeenCalledTimes(1);
    expect(getAllDocumentFormatsFromDocumentEditorBinaryData).toHaveBeenCalledWith(loaded, false);
    expectTitleAndHeadingInBinary(loaded);

    const [pageId, payload] = pageService.updateDescriptionBinary.mock.calls[0] as [string, TDocumentPayload];
    expect(pageId).toBe(PAGE_ID);
    expectPersistedFields(payload);
    expectTitleAndHeadingInBinary(payload.description_binary);
  });

  it("returns stored binary without codec work when description_binary is present", async () => {
    const binary = getBinaryDataFromDocumentEditorHTMLString(BODY_HTML, TITLE);
    pageService.fetchDescriptionBinary.mockResolvedValue(Buffer.from(binary));

    const loaded = await hooks.fetch!({
      context,
      documentName: PAGE_ID,
      instance: {},
    } as FetchPayloadWithContext);

    expect(Buffer.from(loaded)).toEqual(Buffer.from(binary));
    expect(getAllDocumentFormatsFromDocumentEditorBinaryData).not.toHaveBeenCalled();
    expect(pageService.updateDescriptionBinary).not.toHaveBeenCalled();
    expectTitleAndHeadingInBinary(loaded);
  });
});
