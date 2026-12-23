/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useState, type ReactNode } from "react";
import { Dialog, DialogContent, DialogTitle } from "@makeplane/propel/components/dialog";
import { CloseOutline, DownloadOutline } from "@makeplane/propel/icons";
import { useTranslation } from "@plane/i18n";
import { cn } from "@plane/utils";
import { previewKind } from "./preview-kind";

type AttachmentLinkProps = {
  name: string;
  href: string | undefined;
  kind?: "image" | "video";
  className?: string;
  children?: ReactNode;
};

/** Use only media elements for untrusted uploads. Keep the original, permission-checked file route. */
export function AttachmentLink({ name, href, kind = previewKind(name), className, children }: AttachmentLinkProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [fullSize, setFullSize] = useState(false);
  const [failed, setFailed] = useState(false);
  const download = t("page_navigation_pane.tabs.assets.download_button");

  if (!href) return <span className={className}>{children ?? name}</span>;
  if (!kind) {
    return (
      <a className={className} href={href} download={name} onClick={(event) => event.stopPropagation()}>
        {children ?? name}
      </a>
    );
  }

  return (
    <>
      <button
        type="button"
        className={className}
        aria-haspopup="dialog"
        aria-label={name}
        onClick={(event) => {
          event.stopPropagation();
          setFailed(false);
          setFullSize(false);
          setOpen(true);
        }}
      >
        {children ?? name}
      </button>
      {open && (
        <Dialog open onOpenChange={setOpen}>
          <DialogContent size="xl" aria-label={name} onClick={(event) => event.stopPropagation()}>
            <div className="flex min-w-0 items-center gap-3 border-b border-subtle px-4 py-3">
              <div className="min-w-0 flex-1 truncate" title={name}>
                <DialogTitle>{name}</DialogTitle>
              </div>
              <a
                href={href}
                download={name}
                className="inline-flex shrink-0 items-center gap-1.5 text-body-sm-medium text-accent-primary hover:underline"
              >
                <DownloadOutline aria-hidden className="size-4" />
                {download}
              </a>
              <button
                type="button"
                aria-label={t("close")}
                className="rounded p-1 hover:bg-layer-1-hover"
                onClick={() => setOpen(false)}
              >
                <CloseOutline aria-hidden className="size-5" />
              </button>
            </div>
            <div className="max-h-[76dvh] min-h-24 overflow-auto bg-layer-1">
              {failed ? (
                <p role="alert" className="p-6 text-center text-body-sm-regular text-secondary">
                  {t("attachment.error")}
                </p>
              ) : kind === "video" ? (
                <video
                  className="mx-auto max-h-[76dvh] max-w-full"
                  src={href}
                  controls
                  playsInline
                  onError={() => setFailed(true)}
                />
              ) : (
                <button
                  type="button"
                  className={cn("mx-auto block", fullSize ? "w-max cursor-zoom-out" : "w-full cursor-zoom-in")}
                  aria-pressed={fullSize}
                  aria-label={t("preview")}
                  onClick={() => setFullSize(!fullSize)}
                >
                  <img
                    src={href}
                    alt={name}
                    onError={() => setFailed(true)}
                    className={cn("mx-auto block", fullSize ? "max-w-none" : "max-h-[76dvh] w-full object-contain")}
                  />
                </button>
              )}
            </div>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}
