/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { lazy, Suspense, useState } from "react";
import { observer } from "mobx-react";
// hooks
import { useIssueDetail } from "@/hooks/store/use-issue-detail";
// local imports
import { shouldMountHomePeek } from "./peek-mount";

const HomePeekOverviewsRoot = lazy(function HomePeekOverviewsRoot() {
  return import("../issues/peek-overview/peek-overviews").then((module) => ({
    default: module.HomePeekOverviewsRoot,
  }));
});

export const HomePeek = observer(function HomePeek() {
  const { isPeekOpen } = useIssueDetail();
  const [hasOpenedPeek, setHasOpenedPeek] = useState(isPeekOpen);
  if (isPeekOpen && !hasOpenedPeek) setHasOpenedPeek(true);

  if (!shouldMountHomePeek({ isPeekOpen, hasOpenedPeek })) return null;

  return (
    <Suspense fallback={null}>
      <HomePeekOverviewsRoot />
    </Suspense>
  );
});
