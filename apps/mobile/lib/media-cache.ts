/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { Directory, Paths } from "expo-file-system";
export const temp = () => new Directory(Paths.cache, "plane-preview");
export function clearPreviews() {
  const folder = temp();
  if (folder.exists) folder.delete();
}
