/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import type { ReactNode } from "react";
import { Button } from "@makeplane/propel/components/button";
import { setToast } from "@plane/blocks/toast";
import type { Panel } from "./types";

export const inputClass =
  "w-full min-w-0 rounded-md border border-subtle bg-surface-1 px-2 py-1.5 text-body-sm-regular text-primary placeholder:text-tertiary focus:border-accent-strong";
export const formClass = "space-y-3 rounded-lg border border-subtle bg-surface-2 p-3";
export const gridClass = "grid gap-2 [grid-template-columns:repeat(auto-fit,minmax(min(100%,11rem),1fr))]";
export const lineClass = "flex flex-wrap items-center gap-2";
export const linkClass = "break-words text-accent-primary hover:underline";

type Action = {
  label: string;
  onClick?: () => void;
  disabled?: boolean;
  primary?: boolean;
  submit?: boolean;
};

export function ActionButton({ label, onClick, disabled, primary, submit }: Action) {
  return (
    <Button
      variant={primary ? "primary" : "secondary"}
      type={submit ? "submit" : "button"}
      size="sm"
      stretch="auto"
      disabled={disabled}
      label={label}
      onClick={onClick}
    />
  );
}

export function Field({ title, children }: { title: string; children: ReactNode }) {
  return (
    <label className="block min-w-0 space-y-1">
      <span className="block text-body-xs-medium text-secondary">{title}</span>
      {children}
    </label>
  );
}

export function Choices({
  name,
  label,
  options,
  value,
}: {
  name: string;
  label: string;
  options: string[];
  value?: string;
}) {
  return (
    <Field title={label}>
      <select className={inputClass} name={name} defaultValue={value}>
        {options.map((option) => (
          <option key={option} value={option}>
            {option}
          </option>
        ))}
      </select>
    </Field>
  );
}

export function EvidenceField({
  files,
  image,
  selected,
}: {
  files: Panel["files"];
  image?: boolean;
  selected?: string;
}) {
  return (
    <div className={gridClass}>
      {files.length > 0 && (
        <Field title="Existing attachment">
          <select className={inputClass} name={image ? "screenshot_id" : "evidence_id"} defaultValue={selected ?? ""}>
            <option value="">None</option>
            {files.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
        </Field>
      )}
      <Field title={image ? "Upload a gameplay screenshot" : "Upload a screenshot or clip"}>
        <input className={inputClass} type="file" name="upload" accept={image ? "image/*" : "image/*,video/*"} />
      </Field>
    </div>
  );
}

export function CopyDraft({ text, title }: { text: string; title: string }) {
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setToast({ type: "success", title: "Draft copied" });
    } catch {
      setToast({ type: "error", title: "Select the draft and copy it manually." });
    }
  };
  return (
    <details className="space-y-2">
      <summary className="cursor-pointer text-body-sm-medium text-primary">{title}</summary>
      <textarea className={inputClass} readOnly rows={6} value={text} aria-label={title} />
      <ActionButton label="Copy draft" onClick={() => void copy()} />
    </details>
  );
}
