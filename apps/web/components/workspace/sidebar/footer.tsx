/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { observer } from "mobx-react";
import Link from "next/link";
import { useParams, usePathname } from "next/navigation";
import useSWR from "swr";
import { Icon } from "@makeplane/propel/components/icon";
import { IconButton } from "@makeplane/propel/components/icon-button";
import { InboxOutline, SearchOutline } from "@makeplane/propel/icons";
import { useTranslation } from "@plane/i18n";
import { useWorkspaceNotifications } from "@/hooks/store/notifications";
import { usePowerK } from "@/hooks/store/use-power-k";
import { HelpMenuRoot } from "./help-section/root";
import { UserMenuRoot } from "./user-menu-root";
import { WorkspaceMenuRoot } from "./workspace-menu-root";

export const WorkspaceSidebarFooter = observer(function WorkspaceSidebarFooter() {
  const { t } = useTranslation();
  const { workspaceSlug } = useParams();
  const pathname = usePathname();
  const { togglePowerKModal } = usePowerK();
  const { unreadNotificationsCount, getUnreadNotificationsCount } = useWorkspaceNotifications();
  const slug = workspaceSlug?.toString();
  useSWR(slug ? ["WORKSPACE_UNREAD_NOTIFICATION_COUNT", slug] : null, ([, workspace]) =>
    getUnreadNotificationsCount(workspace)
  );
  if (!slug) return null;

  const hasUnread =
    unreadNotificationsCount.total_unread_notifications_count > 0 ||
    unreadNotificationsCount.mention_unread_notifications_count > 0;
  const inboxPath = `/${slug}/notifications/`;
  const isInbox = pathname.replace(/\/?$/, "/") === inboxPath;
  const inboxLabel = t("sidebar.inbox");

  return (
    <div className="mt-auto flex h-12 shrink-0 items-center justify-between gap-2 border-t border-subtle bg-surface-1 px-3">
      <WorkspaceMenuRoot />
      <div className="flex shrink-0 items-center gap-1">
        <IconButton
          size="md"
          variant="ghost"
          icon={<Icon icon={SearchOutline} />}
          aria-label={t("power_k.search_menu.search_commands")}
          aria-haspopup="dialog"
          onClick={() => togglePowerKModal(true)}
        />
        <HelpMenuRoot />
        <IconButton
          size="md"
          variant="ghost"
          nativeButton={false}
          render={<Link href={inboxPath} />}
          aria-label={inboxLabel}
          aria-current={isInbox ? "page" : undefined}
          icon={
            <span className="relative flex">
              <Icon icon={InboxOutline} />
              {hasUnread && <span className="absolute -top-0.5 -right-0.5 size-1.5 rounded-full bg-danger-primary" />}
            </span>
          }
        />
        <UserMenuRoot />
      </div>
    </div>
  );
});
