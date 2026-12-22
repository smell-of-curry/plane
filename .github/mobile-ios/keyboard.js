/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { Keyboard } from "react-native";

// Installed only in the temporary simulator target. iOS reports the frame of
// the whole input view here, including suggestions above the key grid.
Keyboard.addListener("keyboardDidShow", ({ endCoordinates }) => {
  const top = Math.round(endCoordinates.screenY);
  void fetch("http://127.0.0.1:8765/keyboard?top=" + top, { method: "POST" }).catch(() => {});
});
