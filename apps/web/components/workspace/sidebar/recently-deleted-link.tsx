/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { observer } from "mobx-react";
import Link from "next/link";
import { useParams, usePathname } from "next/navigation";
import { ListItem, ListItemLabel } from "@makeplane/propel/components/list";
import { ListItemLink } from "@makeplane/propel/elements/list";
import { DeleteOutline } from "@makeplane/propel/icons";
import { useAppTheme } from "@/hooks/store/use-app-theme";

export const RecentlyDeletedSidebarLink = observer(function RecentlyDeletedSidebarLink() {
  const { workspaceSlug } = useParams();
  const pathname = usePathname();
  const { toggleSidebar, toggleExtendedSidebar } = useAppTheme();
  const href = `/${workspaceSlug}/recently-deleted`;

  return (
    <ListItem density="comfortable">
      <ListItemLink
        href={href}
        render={<Link href={href} />}
        aria-current={pathname.replace(/\/$/, "") === href ? "page" : undefined}
        onClick={() => {
          if (window.innerWidth < 768) toggleSidebar(true);
          toggleExtendedSidebar(false);
        }}
      >
        <DeleteOutline className="size-4 shrink-0" />
        <ListItemLabel>Recently Deleted</ListItemLabel>
      </ListItemLink>
    </ListItem>
  );
});
