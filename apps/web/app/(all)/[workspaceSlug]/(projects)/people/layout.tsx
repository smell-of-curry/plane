/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { Outlet, useParams } from "react-router";
import { AppHeader } from "@/components/core/app-header";
import { PeopleHeader } from "./header";

export default function PeopleLayout() {
  const { roomId } = useParams();
  return (
    <>
      {!roomId && <AppHeader header={<PeopleHeader />} />}
      <div className="relative h-full w-full overflow-hidden">
        <Outlet />
      </div>
    </>
  );
}
