/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { deployment, nativeScheme } from "../lib/deployment";
import { externalRoute } from "../lib/logic";

export function redirectSystemPath({ path }: { path: string; initial: boolean }) {
  return externalRoute(path, deployment, nativeScheme);
}
