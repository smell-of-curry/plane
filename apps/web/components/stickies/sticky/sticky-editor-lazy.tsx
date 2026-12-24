/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { forwardRef, lazy, Suspense, useRef } from "react";
import type { ForwardedRef, MutableRefObject } from "react";
// plane imports
import type { EditorRefApi } from "@plane/editor";
import { cn } from "@plane/utils";

import type { StickyEditorWrapperProps as TProps } from "@/components/editor/sticky-editor/editor";

const LazyStickyEditor = lazy(() =>
  import("@/components/editor/sticky-editor/editor").then((module) => ({
    default: module.StickyEditor,
  }))
);

function isMutableRefObject<T>(ref: ForwardedRef<T>): ref is MutableRefObject<T | null> {
  return !!ref && typeof ref === "object" && "current" in ref;
}

function stickyEditorPlaceholder(placeholder: TProps["placeholder"], value: string) {
  if (typeof placeholder === "function") return placeholder(false, value);
  return placeholder ?? "";
}

export const StickyEditor = forwardRef<EditorRefApi, TProps>(function StickyEditor(props, ref) {
  const pendingFocusRef = useRef(false);
  const placeholder = stickyEditorPlaceholder(props.placeholder, props.initialValue ?? "");

  const focusEditor = () => {
    if (!isMutableRefObject<EditorRefApi>(ref)) return;
    ref.current?.focus("end");
  };

  return (
    <Suspense
      fallback={
        <div
          role="presentation"
          className={cn(props.parentClassName, props.containerClassName)}
          onMouseDown={() => {
            pendingFocusRef.current = true;
          }}
        >
          {placeholder}
        </div>
      }
    >
      <LazyStickyEditor
        {...props}
        ref={ref}
        handleEditorReady={(ready) => {
          props.handleEditorReady?.(ready);
          if (!ready || !pendingFocusRef.current) return;
          pendingFocusRef.current = false;
          requestAnimationFrame(focusEditor);
        }}
      />
    </Suspense>
  );
});

StickyEditor.displayName = "StickyEditor";
