/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

export function previewKind(name: string): "image" | "video" | undefined {
  if (/\.(png|jpe?g|gif|webp|avif|bmp)$/i.test(name)) return "image";
  if (/\.(mp4|webm|mov)$/i.test(name)) return "video";
  return undefined;
}
