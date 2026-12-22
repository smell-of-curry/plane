/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useLocalSearchParams, useRouter } from "expo-router";
import { useEffect } from "react";
import type { Issue } from "../lib/contracts";
import { apiRoot } from "../lib/deployment";
import { issueRoute, parseWorkItemRef } from "../lib/logic";
import { useRead, useSession } from "../lib/session";
import { Empty, Load } from "../lib/ui";

export default function Browse() {
  const { item, view } = useLocalSearchParams<{ item?: string; view?: string }>();
  const router = useRouter();
  const { refresh } = useSession();
  const ref = typeof item === "string" ? parseWorkItemRef(item) : null;
  const path = ref ? apiRoot + "work-items/" + encodeURIComponent(ref) + "/" : "";
  const { data, error } = useRead<Issue>(path, !!ref);
  useEffect(() => {
    if (!data?.id || !data?.project_id) return;
    router.replace(issueRoute(data.project_id, data.id, view === "qa"));
  }, [data, router, view]);
  if (!ref) return <Empty title="Work item unavailable" hint="This link is not valid for this workspace." />;
  if (!data) return <Load error={error} retry={refresh} />;
  return <Load error={undefined} retry={refresh} />;
}
