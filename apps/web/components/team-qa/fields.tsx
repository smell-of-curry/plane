/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useRef, useState, type ReactNode } from "react";
import { Button } from "@makeplane/propel/components/button";
import { setToast } from "@plane/blocks/toast";
import { UploadOutline } from "@makeplane/propel/icons";
import { useTranslation } from "@plane/i18n";
import { cn } from "@plane/utils";
import { validDrop } from "./helpers";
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
  const { t } = useTranslation();
  const picker = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [name, setName] = useState("");
  const label = image ? t("team_qa.drop_image") : t("team_qa.drop");
  const clear = () => {
    if (picker.current) picker.current.value = "";
    setName("");
  };
  return (
    <div className={gridClass}>
      {files.length > 0 && (
        <Field title="Existing attachment">
          <select
            disabled={!!name}
            className={inputClass}
            name={image ? "screenshot_id" : "evidence_id"}
            defaultValue={selected ?? ""}
          >
            <option value="">None</option>
            {files.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
        </Field>
      )}
      <div className="min-w-0 space-y-1">
        <label
          className={cn(
            "flex min-h-16 cursor-pointer items-center justify-center gap-2 rounded-lg border border-dashed px-3 py-2 text-center text-body-xs-medium wrap-anywhere hover:border-accent-strong focus-within:ring-2 focus-within:ring-accent-strong motion-safe:transition-colors",
            dragging
              ? "border-accent-strong bg-accent-primary/10 text-accent-primary"
              : "border-strong bg-surface-1 text-secondary"
          )}
          onDragOver={(event) => {
            if (!event.dataTransfer.types.includes("Files")) return;
            event.preventDefault();
            event.stopPropagation();
            event.dataTransfer.dropEffect = "copy";
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(event) => {
            event.stopPropagation();
            event.preventDefault();
            setDragging(false);
            const files = event.dataTransfer.files;
            if (!picker.current || !validDrop(files, image)) {
              setToast({ type: "error", title: t("team_qa.invalid_file") });
              return;
            }
            picker.current.files = files;
            setName(files[0].name);
          }}
        >
          <UploadOutline aria-hidden className="pointer-events-none size-4 shrink-0" />
          <span className="pointer-events-none">{name || label}</span>
          <input
            aria-label={label}
            ref={picker}
            className="sr-only"
            type="file"
            name="upload"
            accept={image ? "image/*" : "image/*,video/*"}
            onChange={(event) => {
              const files = event.target.files;
              if (files?.length && !validDrop(files, image)) {
                clear();
                setToast({ type: "error", title: t("team_qa.invalid_file") });
              } else setName(files?.[0]?.name ?? "");
            }}
          />
        </label>
        {name && <ActionButton label={t("remove")} onClick={clear} />}
      </div>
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
