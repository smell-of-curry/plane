/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useState } from "react";
import { isNil } from "lodash-es";
import { observer } from "mobx-react";
// plane-i18n
import { EUserPermissions, EUserPermissionsLevel } from "@plane/constants";
import { useTranslation } from "@plane/i18n";
// UI
import { IconButton } from "@makeplane/propel/elements/icon-button";
import { SubscribeOutline, UnsubscribeOutline } from "@makeplane/propel/icons";
import { Button } from "@makeplane/propel/components/button";
import { setToast } from "@plane/blocks/toast";
import { EIssueServiceType } from "@plane/types";
import { Loader } from "@plane/blocks/skeleton";
// hooks
import { useIssueDetail } from "@/hooks/store/use-issue-detail";
import { useUserPermissions } from "@/hooks/store/user";

export type TIssueSubscription = {
  workspaceSlug: string;
  projectId: string;
  issueId: string;
  serviceType?: EIssueServiceType;
};

export const IssueSubscription = observer(function IssueSubscription(props: TIssueSubscription) {
  const { workspaceSlug, projectId, issueId, serviceType = EIssueServiceType.ISSUES } = props;
  const { t } = useTranslation();
  // hooks
  const {
    subscription: { getSubscriptionByIssueId },
    createSubscription,
    removeSubscription,
  } = useIssueDetail(serviceType);
  // state
  const [loading, setLoading] = useState(false);
  // hooks
  const { allowPermissions } = useUserPermissions();

  const isSubscribed = getSubscriptionByIssueId(issueId);
  const isEditable = allowPermissions(
    [EUserPermissions.ADMIN, EUserPermissions.MEMBER],
    EUserPermissionsLevel.PROJECT,
    workspaceSlug,
    projectId
  );

  const handleSubscription = async () => {
    setLoading(true);
    try {
      if (isSubscribed) await removeSubscription(workspaceSlug, projectId, issueId);
      else await createSubscription(workspaceSlug, projectId, issueId);
      setToast({
        type: "success",
        title: t("toast.success"),
        message: isSubscribed
          ? t("issue.subscription.actions.unsubscribed")
          : t("issue.subscription.actions.subscribed"),
      });
      setLoading(false);
    } catch {
      setLoading(false);
      setToast({
        type: "error",
        title: t("toast.error"),
        message: t("common.error.message"),
      });
    }
  };

  if (isNil(isSubscribed))
    return (
      <Loader>
        <span className="hidden md:block">
          <Loader.Item width="106px" height="28px" />
        </span>
        <span className="md:hidden">
          <Loader.Item width="28px" height="28px" />
        </span>
      </Loader>
    );

  const label = loading
    ? t("common.loading")
    : isSubscribed
      ? t("common.actions.unsubscribe")
      : t("common.actions.subscribe");
  const ActionIcon = isSubscribed ? UnsubscribeOutline : SubscribeOutline;
  return (
    <>
      <div className="md:hidden">
        <IconButton
          variant="secondary"
          size="md"
          aria-label={label}
          title={label}
          onClick={handleSubscription}
          disabled={!isEditable || loading}
        >
          <ActionIcon className="size-4" aria-hidden />
        </IconButton>
      </div>
      <div className="hidden md:block">
        <Button
          type="button"
          variant="secondary"
          size="md"
          stretch="auto"
          label={label}
          onClick={handleSubscription}
          disabled={!isEditable || loading}
        />
      </div>
    </>
  );
});
