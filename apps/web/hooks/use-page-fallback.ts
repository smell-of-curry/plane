/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { EditorRefApi, CollaborationState } from "@plane/editor";
// plane editor
import { convertBinaryDataToBase64String, getBinaryDataFromDocumentEditorHTMLString } from "@plane/editor";
// plane types
import type { TDocumentPayload } from "@plane/types";
// hooks
import useAutoSave from "@/hooks/use-auto-save";
import { needsPageWrite, pageSyncQueue } from "./page-fallback-sync";
import type { TPageInstance } from "@/store/pages/base-page";

type TArgs = {
  editorReady: boolean;
  editorRef: React.RefObject<EditorRefApi | null>;
  fetchPageDescription: () => Promise<ArrayBuffer>;
  collaborationState: CollaborationState | null;
  updatePageDescription: (data: TDocumentPayload) => Promise<void>;
  page: TPageInstance;
};

export const usePageFallback = (args: TArgs) => {
  const { editorReady, editorRef, fetchPageDescription, collaborationState, updatePageDescription, page } = args;
  const hasShownFallbackToast = useRef(false);

  const [isFetchingFallbackBinary, setIsFetchingFallbackBinary] = useState(false);

  // Derive connection failure from collaboration state
  const hasConnectionFailed = collaborationState?.stage.kind === "disconnected";

  const queue = useMemo(pageSyncQueue, [page.id]);
  const current = useRef(false);
  const activePage = useRef(page);
  useEffect(() => {
    current.current = hasConnectionFailed;
    activePage.current = page;
    return () => {
      current.current = false;
    };
  }, [page, hasConnectionFailed]);

  const sync = useCallback(async () => {
    if (!current.current) return;
    if (activePage.current !== page) return;
    const editor = editorRef.current;
    if (!editor) return;

    // Show toast notification when fallback mechanism kicks in (only once)
    if (!hasShownFallbackToast.current) {
      console.warn("Websocket Connection lost, your changes are being saved using backup mechanism.");
      hasShownFallbackToast.current = true;
    }

    try {
      setIsFetchingFallbackBinary(true);

      const latestEncodedDescription = await fetchPageDescription();
      // An in-flight save may finish during reconnect. Never merge into a
      // different page or an editor that has already unmounted.
      if (activePage.current !== page || editorRef.current !== editor) return;
      let latestDecodedDescription: Uint8Array;
      if (latestEncodedDescription && latestEncodedDescription.byteLength > 0) {
        latestDecodedDescription = new Uint8Array(latestEncodedDescription);
      } else {
        const pageDescriptionHtml = page.description_html;
        latestDecodedDescription = getBinaryDataFromDocumentEditorHTMLString(
          pageDescriptionHtml ?? "<p></p>",
          page.name
        );
      }

      editor.setProviderDocument(latestDecodedDescription);
      // Keep receiving edits from other users while the live service is down.
      if (!page.isContentEditable) return;
      const { binary, html, json } = editor.getDocument();
      if (!binary || !json) return;
      if (latestEncodedDescription?.byteLength && !needsPageWrite(latestDecodedDescription, binary)) return;
      const encodedBinary = convertBinaryDataToBase64String(binary);

      await updatePageDescription({
        description_binary: encodedBinary,
        description_html: html,
        description_json: json,
      });
    } catch (error: any) {
      console.error(error);
    } finally {
      setIsFetchingFallbackBinary(false);
    }
  }, [editorRef, fetchPageDescription, updatePageDescription, page]);

  // The parent can recreate handlers on every render. Starting another
  // request on each identity change would make the loading state self-trigger.
  const latest = useRef(sync);
  useEffect(() => {
    latest.current = sync;
  }, [sync]);
  const handleUpdateDescription = useCallback(() => queue(latest.current), [queue]);

  useEffect(() => {
    if (hasConnectionFailed && editorReady) {
      void handleUpdateDescription();
    } else {
      // Reset toast flag when connection is restored
      hasShownFallbackToast.current = false;
    }
  }, [editorReady, handleUpdateDescription, hasConnectionFailed]);

  useAutoSave(handleUpdateDescription);

  return { isFetchingFallbackBinary };
};
