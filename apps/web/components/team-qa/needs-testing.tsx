/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { observer } from "mobx-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import useSWR from "swr";
import { Collapsible } from "@makeplane/propel/components/collapsible";
import { ListItem, ListItemLabel } from "@makeplane/propel/components/list";
import { ListItemLink } from "@makeplane/propel/elements/list";
import { API_BASE_URL } from "@plane/constants";
import { useTranslation } from "@plane/i18n";
import { APIService } from "@/services/api.service";
import { useAppTheme } from "@/hooks/store/use-app-theme";
import { useUser } from "@/hooks/store/user";
import useLocalStorage from "@/hooks/use-local-storage";
import { useReviewRefresh } from "./client";
import { needsTestingHref, needsTestingPath, uniqueNeedsTesting, type NeedsTestingItem } from "./needs-testing-links";

class TestingService extends APIService {}
const client = new TestingService(API_BASE_URL);

export const NeedsTestingSidebar = observer(function NeedsTestingSidebar({
  workspaceSlug,
}: {
  workspaceSlug: string;
}) {
  const { t } = useTranslation();
  const pathname = usePathname();
  const { data: user } = useUser();
  const { toggleSidebar, toggleExtendedSidebar } = useAppTheme();
  const { storedValue, setValue } = useLocalStorage<boolean>("is_needs_testing_menu_open", true);
  const url = needsTestingPath(workspaceSlug);
  const { data, error, mutate } = useSWR(
    user?.id && workspaceSlug ? [url, user.id] : null,
    async () => (await client.get(url)).data as NeedsTestingItem[],
    { refreshInterval: 30000, shouldRetryOnError: false }
  );
  useReviewRefresh(mutate);
  const rows = uniqueNeedsTesting(data);
  if (error || !rows.length) return null;
  return (
    <Collapsible
      placement="sidebar"
      open={storedValue !== false}
      onOpenChange={setValue}
      trigger={<span className="text-body-xs-semibold whitespace-nowrap text-tertiary">{t("needs_testing")}</span>}
    >
      <div className="mt-0.5 flex flex-col gap-px">
        {rows.map((row) => {
          const href = needsTestingHref(workspaceSlug, row.identifier);
          const active = pathname.includes(`/browse/${row.identifier}`);
          return (
            <ListItem key={row.id} density="comfortable">
              <ListItemLink
                href={href}
                render={<Link href={href} />}
                aria-current={active ? "page" : undefined}
                onClick={() => {
                  if (window.innerWidth < 768) toggleSidebar(true);
                  toggleExtendedSidebar(false);
                }}
              >
                <ListItemLabel>{row.title}</ListItemLabel>
              </ListItemLink>
            </ListItem>
          );
        })}
      </div>
    </Collapsible>
  );
});
